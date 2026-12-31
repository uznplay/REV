const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { registerRevBrowserTools, REV_MCP_INSTRUCTIONS } = require('../rev-mcp-tools');
const { registerAgentIdeTools } = require('../agent-ide-tools');
const { registerOfficeTools } = require('../office-tools');
const { registerMediaAssetTools } = require('../media-asset-tools');
const { registerArmorTools } = require('../armor-tools');
const { instrumentServer } = require('../platform/mcp-gateway');
const { workspace } = require('../platform/workspace');
const { checkForUpdates, getDownloadProgress, downloadAndLaunchUpdate, applyLightweightUpdate, gitPullUpdate } = require('./github-updater');
const {
  getComponentsStatus,
  startInstallComponents,
  uninstallComponent,
  resolveNgrokBin,
  setOnMuseUpdated,
} = require('./component-manager');

let __museStudioCache;
let __museStudioError = null;
function invalidateMuseStudioCache(compDir) {
  __museStudioCache = null;
  __museStudioError = null;
  if (!compDir) return;
  const norm = path.resolve(compDir).toLowerCase() + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.toLowerCase().startsWith(norm)) {
      delete require.cache[key];
    }
  }
  console.log('[muse-studio] Cleared module cache after update:', compDir);
}
setOnMuseUpdated(({ destDir }) => invalidateMuseStudioCache(destDir));
function getOptionalMuseStudio() {
  if (__museStudioCache) return __museStudioCache;
  try {
    const cfg = workspace.config?.components?.['muse-studio'];
    if (cfg && cfg.enabled === false) {
      __museStudioError = 'Component "muse-studio" đang tắt trong config/rev.config.json.';
      return null;
    }
    const compDir = cfg?.dir
      ? (path.isAbsolute(cfg.dir)
          ? cfg.dir
          : (workspace.appDir.includes('app.asar')
              ? path.join(workspace.paths.componentsDir, path.basename(cfg.dir))
              : path.resolve(workspace.root, cfg.dir)))
      : path.join(workspace.paths.componentsDir, 'muse-studio');
    const entry = path.join(compDir, 'index.js');
    if (!fs.existsSync(entry)) {
      __museStudioError = `Không tìm thấy ${entry}`;
      return null;
    }
    const { createMuseStudio } = require(entry);
    __museStudioCache = createMuseStudio({
      dataDir: path.join(workspace.paths.userDataDir, 'muse-studio'),
    });
    __museStudioError = null;
    return __museStudioCache;
  } catch (err) {
    __museStudioError = err?.message || String(err);
    console.warn('[muse-studio] optional component failed to load:', __museStudioError);
    return null;
  }
}

function findNgrokBin() {
  return resolveNgrokBin() || 'ngrok';
}

function readSavedNgrokToken() {
  try {
    const p = path.join(workspace.paths.userDataDir, 'ngrok-token.txt');
    if (fs.existsSync(p)) {
      const t = fs.readFileSync(p, 'utf8').trim();
      if (t) return t;
    }
  } catch {}
  const cfgTok = workspace.tunnelConfig().ngrokAuthtoken || '';
  if (cfgTok) return cfgTok;
  // Auto-detect existing ngrok authtoken already configured on this machine
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const localApp = process.env.LOCALAPPDATA || '';
  const ymlCandidates = [
    path.join(localApp, 'ngrok', 'ngrok.yml'),
    path.join(home, '.config', 'ngrok', 'ngrok.yml'),
    path.join(home, '.ngrok2', 'ngrok.yml'),
  ];
  for (const yml of ymlCandidates) {
    try {
      if (!yml || !fs.existsSync(yml)) continue;
      const raw = fs.readFileSync(yml, 'utf8');
      const m = raw.match(/^\s*authtoken\s*:\s*["']?([^"'\s#]+)["']?/im);
      if (m && m[1]) return m[1].trim();
    } catch {}
  }
  return '';
}

async function getNgrokStatus() {
  const token = readSavedNgrokToken();
  const maskedToken = token ? `${token.slice(0, 6)}...${token.slice(-4)}` : '';
  const binPath = resolveNgrokBin();
  const installed = Boolean(binPath);
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch('http://127.0.0.1:4040/api/tunnels', { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      const t = (data.tunnels || []).find((x) => String(x.public_url || '').startsWith('https://'));
      if (t) {
        return {
          installed: true,
          binPath: binPath || '',
          running: true,
          publicUrl: t.public_url,
          mcpUrl: `${t.public_url}/mcp`,
          dashboardUrl: `${t.public_url}/youtube`,
          hasToken: Boolean(token),
          maskedToken,
          error: '',
        };
      }
    }
  } catch {
    /* ngrok not running */
  }
  return {
    installed,
    binPath: binPath || '',
    running: false,
    publicUrl: '',
    mcpUrl: '',
    dashboardUrl: '',
    hasToken: Boolean(token),
    maskedToken,
    error: '',
  };
}

function saveNgrokToken(token) {
  const clean = String(token || '').trim();
  const tokenFile = path.join(workspace.paths.userDataDir, 'ngrok-token.txt');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, clean, 'utf8');
  if (clean && resolveNgrokBin()) {
    execFileSync(findNgrokBin(), ['config', 'add-authtoken', clean], { windowsHide: true, timeout: 10000 });
  }
}

async function restartNgrokTunnel(port, newToken = '') {
  if (newToken && String(newToken).trim()) {
    saveNgrokToken(newToken);
  }
  const resolved = resolveNgrokBin();
  if (!resolved) {
    return {
      ...(await getNgrokStatus()),
      error: 'Chưa cài đặt ngrok. Hãy bấm cài đặt component "ngrok Tunnel" ở mục Components.',
    };
  }
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/IM', 'ngrok.exe', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
  } catch {
    /* not running */
  }
  await new Promise((r) => setTimeout(r, 700));
  const proc = spawn(resolved, ['http', String(port), '--log=stdout'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  proc.unref();

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 600));
    const st = await getNgrokStatus();
    if (st.running) return st;
  }
  return { ...(await getNgrokStatus()), error: 'Chưa kết nối được ngrok. Kiểm tra lại token.' };
}

const ALLOW_ONCE_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err?.message || err}`));
      }
    });
    req.on('error', reject);
  });
}

class EmbeddedMcpServer {
  constructor({ host = '127.0.0.1', port = 9334, rpcServer, onActivity } = {}) {
    this.host = host;
    this.port = Number(port) || 9334;
    this.rpcServer = rpcServer;
    this.onActivity = typeof onActivity === 'function' ? onActivity : () => {};
    this.httpServer = null;
    this.running = false;
    this.lastError = null;
    this.requestCount = 0;
    this.lastRequestAt = null;
    this.toolsCatalog = [];
    this._buildToolsCatalog();
  }

  _buildToolsCatalog() {
    const server = this._createServerInstance();
    this.toolsCatalog = server.__revToolsCatalog || [];
  }

  _createServerInstance() {
    const server = new McpServer(
      {
        name: 'rev-mcp-browser',
        version: '2.0.27',
      },
      {
        instructions: [
          'REV2 unified MCP server: browser automation, local filesystem/terminal (read_file, write_file, edit_file, run_command, etc.), sub-agent swarm, OmniRoute AI routing, and integrated RE toolchain (Static PE, Cheat Engine, x64dbg, UnpackThemida, Ghidra/REA/dnSpy).',
          '',
          REV_MCP_INSTRUCTIONS,
        ].join('\n'),
      }
    );

    const seen = instrumentServer(server);

    const callRpc = async (method, params = {}) => {
      if (!this.rpcServer) {
        throw new Error('RpcServer unavailable inside REV Browser');
      }
      return await this.rpcServer.dispatch(method, params);
    };

    const browserTools = registerRevBrowserTools(server, {
      callRpc,
      callBackend: callRpc,
    });
    const catalogByName = new Map();
    for (const item of (Array.isArray(browserTools) ? browserTools : [])) {
      if (item && item.name) catalogByName.set(item.name, item);
    }

    // Always register core local IDE / filesystem / terminal / agent tools inside REV.exe
    try {
      registerAgentIdeTools(server, { rpc: { call: callRpc } });
    } catch (err) {
      console.warn('[embedded-mcp] registerAgentIdeTools failed:', err?.message || err);
    }

    // Always register zero-dependency Office & TXT tools (Excel, Word, PowerPoint, TXT)
    try {
      registerOfficeTools(server, { z });
      registerMediaAssetTools(server, { z });
      registerArmorTools(server);
    } catch (err) {
      console.warn('[embedded-mcp] registerOfficeTools/ArmorTools failed:', err?.message || err);
    }

    // Always register built-in RE tool layers (Static PE, Cheat Engine, x64dbg, UnpackThemida)
    const revSrcDir = path.resolve(__dirname, '..', 'rev');
    for (const [file, fnName] of [
      ['static-tools.js', 'registerStaticTools'],
      ['ce-tools.js', 'registerCeTools'],
      ['dbg-tools.js', 'registerDbgTools'],
      ['unpack-tools.js', 'registerUnpackTools'],
    ]) {
      try {
        const modPath = path.join(revSrcDir, file);
        if (fs.existsSync(modPath)) {
          const mod = require(modPath);
          if (typeof mod[fnName] === 'function') mod[fnName](server, { z });
        }
      } catch (err) {
        console.warn(`[embedded-mcp] ${fnName} failed:`, err?.message || err);
      }
    }

    // Optional downloaded component: Muse Studio
    const muse = getOptionalMuseStudio();
    if (muse && typeof muse.registerMcpTools === 'function') {
      try {
        muse.registerMcpTools(server, z);
      } catch (err) {
        console.warn('[embedded-mcp] muse-studio MCP tools failed:', err?.message || err);
      }
    }

    for (const name of seen) {
      if (!catalogByName.has(name)) {
        catalogByName.set(name, { name, category: 'unified' });
      }
    }
    server.__revToolsCatalog = [...catalogByName.values()];
    return server;
  }

  getEndpoint() {
    return `http://${this.host}:${this.port}/mcp`;
  }

  getStatus() {
    return {
      running: this.running,
      host: this.host,
      port: this.port,
      endpoint: this.getEndpoint(),
      transport: 'streamable-http',
      lastError: this.lastError,
      requestCount: this.requestCount,
      lastRequestAt: this.lastRequestAt,
      toolsCount: this.toolsCatalog.length,
      tools: this.toolsCatalog,
    };
  }

  _emitActivity() {
    this.onActivity(this.getStatus());
  }

  start() {
    if (this.httpServer && this.running) {
      return Promise.resolve(this.getStatus());
    }

    return new Promise((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version'
        );
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
        const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

        if (req.method === 'GET' && pathname === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ...this.getStatus(), tools: undefined }));
          return;
        }

        if (req.method === 'GET' && pathname === '/tools') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ count: this.toolsCatalog.length, tools: this.toolsCatalog }, null, 2));
          return;
        }

        // Ngrok status & restart API for compact MCP popup
        if (req.method === 'GET' && pathname === '/api/ngrok/status') {
          const st = await getNgrokStatus();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ...st, localMcpUrl: `http://127.0.0.1:${this.port}/mcp`, toolsCount: this.toolsCatalog.length }));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/ngrok/restart') {
          try {
            const body = await readJsonBody(req);
            const st = await restartNgrokTunnel(this.port, body.token || '');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ...st, localMcpUrl: `http://127.0.0.1:${this.port}/mcp`, toolsCount: this.toolsCatalog.length }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: err?.message || String(err) }));
          }
          return;
        }

        // GitHub Updater API
        if (req.method === 'GET' && pathname === '/api/update/check') {
          try {
            const st = await checkForUpdates();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(st));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }
        if (req.method === 'GET' && pathname === '/api/update/progress') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ...getDownloadProgress() }));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/update/apply') {
          try {
            const body = await readJsonBody(req);
            if (body.mode === 'quick') {
              const out = await applyLightweightUpdate({ latestTag: body.latestTag, zipUrl: body.zipUrl });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
              setTimeout(() => {
                try {
                  const { app } = require('electron');
                  app.relaunch();
                  app.exit(0);
                } catch {}
              }, 800);
            } else if (body.mode === 'git') {
              const out = gitPullUpdate();
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            } else if (body.async) {
              const cur = getDownloadProgress();
              if (!cur.active) {
                downloadAndLaunchUpdate(body.installerUrl, body.installerName).catch(() => {});
              }
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, started: true }));
            } else {
              const out = await downloadAndLaunchUpdate(body.installerUrl, body.installerName);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            }
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Components (Ghidra, REA, dnSpy, OmniRoute) Downloader API
        if (req.method === 'GET' && pathname === '/api/components/status') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(getComponentsStatus()));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/components/install') {
          try {
            const body = await readJsonBody(req);
            const out = await startInstallComponents(body.id || 'all');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }
        if (req.method === 'POST' && pathname === '/api/components/uninstall') {
          try {
            const body = await readJsonBody(req);
            const out = await uninstallComponent(body.id);
            res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }

        // Optional Muse Studio Component (/muse UI + /api/muse/*)
        if (pathname === '/muse' || pathname === '/muse/' || pathname.startsWith('/api/muse')) {
          const muse = getOptionalMuseStudio();
          if (!muse) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: __museStudioError || 'Component "muse-studio" chưa được cài đặt hoặc đang tắt trong config/rev.config.json.' }));
            return;
          }
          const handled = await muse.handleRequest(req, res, pathname, parsedUrl);
          if (handled) return;
        }

        // YouTube Auto-Post Management Dashboard + REST API
        if (req.method === 'GET' && pathname === '/armor') {
          const htmlPath = path.join(__dirname, 'ui', 'armor-dashboard.html');
          try {
            const html = fs.readFileSync(htmlPath, 'utf8');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`Failed to load Armor Dashboard: ${err?.message || err}`);
          }
          return;
        }

        if (pathname.startsWith('/api/armor/')) {
          const am = global.__REV_ARMOR_MANAGER__;
          if (!am) {
            res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'ArmorManager unavailable' }));
            return;
          }
          try {
            if (req.method === 'GET' && pathname === '/api/armor/status') {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(await am.getStatus()));
              return;
            }
            if (req.method === 'GET' && pathname === '/api/armor/config') {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(am.getConfig()));
              return;
            }
            if (req.method === 'GET' && pathname === '/api/armor/logs') {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(am.getLogs()));
              return;
            }
            const body = req.method === 'POST' ? await readJsonBody(req) : {};
            if (req.method === 'POST' && pathname === '/api/armor/config') {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(am.updateConfig(body || {})));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/armor/divert') {
              const st = body?.action === 'stop' ? await am.stopDivert() : await am.startDivert();
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(st));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/armor/hud') {
              const st = body?.action === 'stop' ? await am.stopHud() : await am.startHud();
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(st));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/armor/test-providers') {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(await am.testProviders()));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/armor/cli') {
              const args = Array.isArray(body?.args) ? body.args : [];
              const result = body?.target === 'trae' ? await am.runTraeCli(args) : await am.runCli(args);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/armor/logs/clear') {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(am.clearLogs()));
              return;
            }
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
            return;
          }
        }

        if (req.method === 'GET' && pathname === '/youtube') {
          const htmlPath = path.join(__dirname, 'ui', 'youtube-dashboard.html');
          try {
            const html = fs.readFileSync(htmlPath, 'utf8');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`Failed to load YouTube Dashboard: ${err?.message || err}`);
          }
          return;
        }

        if (pathname.startsWith('/api/youtube/')) {
          try {
            if (req.method === 'GET' && pathname === '/api/youtube/state') {
              const st = await this.rpcServer.dispatch('youtube.status', {});
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(st));
              return;
            }
            if (req.method === 'GET' && pathname === '/api/youtube/thumb') {
              const filePath = parsedUrl.searchParams.get('path') || '';
              const abs = path.resolve(filePath);
              const ext = path.extname(abs).toLowerCase();
              const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
              if (!filePath || !mimeMap[ext] || !fs.existsSync(abs)) {
                res.writeHead(404);
                res.end();
                return;
              }
              res.writeHead(200, { 'Content-Type': mimeMap[ext], 'Cache-Control': 'no-cache' });
              fs.createReadStream(abs).pipe(res);
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/pick-videos') {
              const files = await this.rpcServer.dispatch('youtube.pick_videos', {});
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ files }));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/pick-thumbnail') {
              const file = await this.rpcServer.dispatch('youtube.pick_thumbnail', {});
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ file }));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/enqueue') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.enqueue', body);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'GET' && pathname === '/api/youtube/accounts') {
              const accounts = await this.rpcServer.dispatch('youtube.accounts_list', {});
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ accounts }));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/add') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.accounts_add', body);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/update') {
              const body = await readJsonBody(req);
              const accounts = await this.rpcServer.dispatch('youtube.accounts_update', body);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ accounts }));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/remove') {
              const body = await readJsonBody(req);
              const accounts = await this.rpcServer.dispatch('youtube.accounts_remove', body);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ accounts }));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/import-cookies') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.accounts_import_cookies', body);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/open') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.open_studio', { accountId: body.id });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/check-proxy') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.accounts_check_proxy', { id: body.id });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/sync-channel') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.accounts_sync_channel', { id: body.id, listManaged: true });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/recheck') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.accounts_recheck', { id: body.id });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/accounts/switch-channel') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.accounts_switch_channel', { id: body.id, targetName: body.targetName });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/open-url') {
              const body = await readJsonBody(req);
              const result = await this.rpcServer.dispatch('youtube.open_url', body);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && pathname === '/api/youtube/action') {
              const body = await readJsonBody(req);
              const allowed = new Set(['open_studio', 'start', 'stop', 'retry', 'remove', 'clear_finished', 'clear_logs', 'check_state']);
              if (!allowed.has(body.action)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `Invalid action: ${body.action}` }));
                return;
              }
              const result = await this.rpcServer.dispatch(`youtube.${body.action}`, body);
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
              return;
            }
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: err?.message || String(err) }));
            return;
          }
        }

        if (pathname === '/mcp') {
          if (req.method === 'DELETE') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          if (req.method === 'GET') {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                error: { code: -32000, message: 'Method not allowed (stateless Streamable HTTP MCP)' },
                id: null,
              })
            );
            return;
          }

          if (req.method === 'POST') {
            let body;
            try {
              body = await readJsonBody(req);
            } catch (err) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  error: { code: -32700, message: err?.message || 'Parse error' },
                  id: null,
                })
              );
              return;
            }

            this.requestCount += 1;
            this.lastRequestAt = new Date().toISOString();
            this._emitActivity();

            const accept = String(req.headers.accept || '');
            if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
              req.headers.accept = 'application/json, text/event-stream';
            }

            const mcpServer = this._createServerInstance();
            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: undefined,
              enableJsonResponse: true,
            });

            res.on('close', () => {
              transport.close().catch(() => {});
              mcpServer.close().catch(() => {});
            });

            try {
              await mcpServer.connect(transport);
              await transport.handleRequest(req, res, body);
            } catch (err) {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    error: { code: -32603, message: err?.message || 'Internal MCP error' },
                    id: null,
                  })
                );
              }
            }
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      });

      // Prevent Node's default 5s keepAliveTimeout from racing ngrok/reverse-proxy pooled connections (causes 502 Bad Gateway)
      server.keepAliveTimeout = 65000;
      server.headersTimeout = 70000;
      server.requestTimeout = 120000;
      server.on('clientError', (_err, socket) => {
        try {
          if (socket && socket.writable && !socket.destroyed) {
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          }
        } catch {
          /* ignore closed socket */
        }
      });

      const tryListen = (candidatePort, attemptsLeft) => {
        const onError = (err) => {
          if (err && err.code === 'EADDRINUSE' && attemptsLeft > 0) {
            tryListen(candidatePort + 1, attemptsLeft - 1);
            return;
          }
          this.running = false;
          this.lastError = err?.message || String(err);
          this._emitActivity();
          reject(err);
        };

        server.once('error', onError);
        server.listen(candidatePort, this.host, () => {
          server.removeListener('error', onError);
          this.port = candidatePort;
          this.httpServer = server;
          this.running = true;
          this.lastError = null;
          this._emitActivity();
          resolve(this.getStatus());
        });
      };

      tryListen(this.port, 10);
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.httpServer) {
        this.running = false;
        return resolve();
      }
      const srv = this.httpServer;
      this.httpServer = null;
      this.running = false;
      srv.close(() => {
        this._emitActivity();
        resolve();
      });
    });
  }
}

module.exports = { EmbeddedMcpServer };
