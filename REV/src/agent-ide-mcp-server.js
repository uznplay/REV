#!/usr/bin/env node
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { spawn } = require('child_process');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createUnifiedServer } = require('./platform/mcp-gateway');
const { workspace } = require('./platform/workspace');
const { reToolsManager } = require('./re-tools-bridge');

const ROOT_DIR = workspace.appDir;
const USER_DATA_DIR = workspace.paths.userDataDir;
const TOOLS_DIR = workspace.paths.toolsDir || path.join(ROOT_DIR, 'tools');
const PORT = workspace.browser.ideMcpPort;
const HOST = process.env.REV_IDE_MCP_HOST || '127.0.0.1';
const TUNNEL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

function getOrCreateToken() {
  if (process.env.REV_IDE_MCP_TOKEN) return process.env.REV_IDE_MCP_TOKEN.trim();
  fs.mkdirSync(USER_DATA_DIR, { recursive: true });
  const tokenFile = path.join(USER_DATA_DIR, 'ide-mcp-token.txt');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {
    /* create new */
  }
  const token = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(tokenFile, token + '\n', 'utf8');
  return token;
}

function createServerInstance() {
  // One gateway = browser + IDE + swarm + OmniRoute + Ghidra/REA/dnSpy tools.
  return createUnifiedServer({ surface: 'all' }).server;
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.download';
    const follow = (u, redirects = 0) => {
      if (redirects > 5) return reject(new Error('Too many redirects downloading cloudflared'));
      https
        .get(u, { headers: { 'User-Agent': 'rev-agent-ide/1.0' } }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            return follow(res.headers.location, redirects + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
          }
          const out = fs.createWriteStream(tmp);
          res.pipe(out);
          out.on('finish', () => {
            out.close(() => {
              fs.renameSync(tmp, dest);
              resolve(dest);
            });
          });
          out.on('error', (err) => {
            try {
              fs.unlinkSync(tmp);
            } catch {
              /* ignore */
            }
            reject(err);
          });
        })
        .on('error', reject);
    };
    follow(url);
  });
}

async function ensureCloudflared() {
  const isWin = process.platform === 'win32';
  const binPath = path.join(TOOLS_DIR, isWin ? 'cloudflared.exe' : 'cloudflared');
  if (fs.existsSync(binPath) && fs.statSync(binPath).size > 1024 * 1024) {
    return binPath;
  }
  const url = isWin
    ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
    : process.platform === 'darwin'
      ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-amd64.tgz'
      : 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64';
  console.log('[IDE-MCP] Downloading cloudflared binary...');
  await downloadFile(url, binPath);
  if (!isWin) fs.chmodSync(binPath, 0o755);
  console.log('[IDE-MCP] cloudflared ready:', binPath);
  return binPath;
}

function loadConfig() {
  const tunnel = workspace.tunnelConfig();
  const gemini = workspace.geminiConfig();
  return {
    tunnel: tunnel.mode,
    ngrokDomain: tunnel.ngrokDomain,
    ngrokAuthtoken: tunnel.ngrokAuthtoken,
    geminiApiKey: gemini.apiKey,
    geminiVisionModels: gemini.visionModels,
  };
}

function findNgrokBin() {
  const localApp = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(TOOLS_DIR, 'ngrok.exe'),
    path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ngrok.exe'),
    path.join(localApp, 'Microsoft', 'WinGet', 'Packages', 'Ngrok.Ngrok_Microsoft.Winget.Source_8wekyb3d8bbwe', 'ngrok.exe'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return 'ngrok';
}

function startNgrokTunnel(port, { domain, authtoken } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['http', String(port), '--log=stdout'];
    if (domain) {
      const cleanDomain = domain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      args.push(`--url=https://${cleanDomain}`);
    }
    if (authtoken) {
      args.push(`--authtoken=${authtoken}`);
    }

    const proc = spawn(findNgrokBin(), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let settled = false;
    let errBuf = '';
    proc.stderr.on('data', (c) => {
      errBuf += c.toString('utf8');
    });
    proc.stdout.on('data', (c) => {
      const s = c.toString('utf8');
      if (s.includes('ERR_NGROK')) errBuf += s;
    });
    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Could not start ngrok (is ngrok installed in PATH?): ${err.message}`));
      }
    });
    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`ngrok exited early (code=${code}): ${errBuf.slice(0, 300)}`));
      } else {
        console.warn(`[IDE-MCP] ngrok exited (code=${code})`);
      }
    });

    const deadline = Date.now() + 20000;
    const poll = async () => {
      if (settled) return;
      if (Date.now() > deadline) {
        settled = true;
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        return reject(new Error(`Timed out waiting for ngrok tunnel URL. ${errBuf.slice(0, 200)}`));
      }
      try {
        const res = await fetch('http://127.0.0.1:4040/api/tunnels');
        if (res.ok) {
          const data = await res.json();
          const t = (data.tunnels || []).find((x) => String(x.public_url || '').startsWith('https://'));
          if (t && t.public_url) {
            settled = true;
            return resolve({ url: t.public_url.replace(/\/+$/, ''), proc });
          }
        }
      } catch {
        /* ngrok API not ready yet */
      }
      setTimeout(poll, 500);
    };
    setTimeout(poll, 700);
  });
}

function startCloudflaredTunnel(port) {
  return new Promise(async (resolve, reject) => {
    try {
      const binPath = await ensureCloudflared();
      const proc = spawn(binPath, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let resolved = false;
      let buf = '';
      const onData = (chunk) => {
        const s = chunk.toString('utf8');
        buf += s;
        if (!resolved) {
          const m = buf.match(TUNNEL_RE);
          if (m) {
            resolved = true;
            resolve({ url: m[0], proc });
          }
        }
      };

      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', (err) => {
        if (!resolved) reject(err);
      });
      proc.on('exit', (code) => {
        if (!resolved) reject(new Error(`cloudflared exited early (code=${code})`));
        else console.warn(`[IDE-MCP] cloudflared exited (code=${code})`);
      });

      setTimeout(() => {
        if (!resolved) {
          try {
            proc.kill();
          } catch {
            /* ignore */
          }
          reject(new Error('Timed out waiting for cloudflared public URL'));
        }
      }, 30000);
    } catch (err) {
      reject(err);
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const MAX = 20 * 1024 * 1024;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX) {
        req.destroy();
        return reject(new Error('Request body too large'));
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function isAuthorized(req, pathname, token) {
  if (pathname === `/mcp/${token}`) return true;
  if (pathname === '/mcp') {
    const auth = req.headers['authorization'] || '';
    if (auth === `Bearer ${token}`) return true;
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    if (url.searchParams.get('token') === token) return true;
  }
  return false;
}

async function runStdio() {
  const server = createServerInstance();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function runHttp() {
  const token = getOrCreateToken();
  let publicBaseUrl = null;
  let tunnelProc = null;

  const httpServer = http.createServer(async (req, res) => {
    // CORS headers for web MCP clients
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'rev-agent-ide', tunnelReady: Boolean(publicBaseUrl) }));
      return;
    }

    if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
      if (!isAuthorized(req, pathname, token)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: invalid or missing MCP token' }));
        return;
      }

      if (req.method === 'DELETE') {
        console.log(`[IDE-MCP HTTP] DELETE ${pathname} -> 200`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless MCP)' }, id: null }));
        return;
      }

      if (req.method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          console.log(`[IDE-MCP HTTP] POST ${pathname} -> 400 (${err.message})`);
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: err.message }, id: null }));
          return;
        }

        const rpcMethod = Array.isArray(body) ? body.map((m) => m?.method).join(',') : body?.method || 'unknown';
        const toolName = body?.params?.name ? ` (${body.params.name})` : '';
        console.log(`[IDE-MCP HTTP] POST ${rpcMethod}${toolName}`);

        // Normalize Accept header so clients sending only application/json or */* do not get 406
        const accept = String(req.headers['accept'] || '');
        if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
          req.headers['accept'] = 'application/json, text/event-stream';
        }

        const server = createServerInstance();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });

        res.on('close', () => {
          transport.close().catch(() => {});
          server.close().catch(() => {});
        });

        try {
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
        } catch (err) {
          console.error('[IDE-MCP] Request error:', err?.message || err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: err?.message || 'Internal error' }, id: null }));
          }
        }
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(PORT, HOST, resolve);
  });

  const localEndpoint = `http://${HOST}:${PORT}/mcp/${token}`;
  console.log(`[IDE-MCP] Local MCP endpoint:  ${localEndpoint}`);

  const cfg = loadConfig();
  const ngrokDomain = process.env.NGROK_DOMAIN || cfg.ngrokDomain || '';
  const ngrokAuthtoken = process.env.NGROK_AUTHTOKEN || cfg.ngrokAuthtoken || '';
  const tunnelMode = (
    process.env.REV_IDE_MCP_TUNNEL ||
    cfg.tunnel ||
    (ngrokDomain ? 'ngrok' : 'cloudflared')
  ).toLowerCase();

  if (tunnelMode !== '0' && tunnelMode !== 'none' && tunnelMode !== 'off') {
    try {
      const t =
        tunnelMode === 'ngrok'
          ? await startNgrokTunnel(PORT, { domain: ngrokDomain, authtoken: ngrokAuthtoken })
          : await startCloudflaredTunnel(PORT);
      publicBaseUrl = t.url;
      tunnelProc = t.proc;
      const publicEndpoint = `${publicBaseUrl}/mcp/${token}`;
      fs.mkdirSync(USER_DATA_DIR, { recursive: true });
      fs.writeFileSync(path.join(USER_DATA_DIR, 'ide-mcp-url.txt'), publicEndpoint + '\n', 'utf8');
      console.log('');
      console.log('====================================================================');
      console.log(`  REV AGENT IDE MCP READY (${tunnelMode.toUpperCase()})`);
      console.log('  Connector URL:');
      console.log(`  ${publicEndpoint}`);
      console.log('====================================================================');
      console.log('');
    } catch (err) {
      console.error(`[IDE-MCP] Tunnel (${tunnelMode}) failed:`, err?.message || err);
    }
  }

  const cleanup = async () => {
    if (tunnelProc) {
      try {
        tunnelProc.kill();
      } catch {
        /* ignore */
      }
    }
    try {
      await reToolsManager.closeAll();
    } catch {
      /* ignore */
    }
    httpServer.close(() => process.exit(0));
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

if (process.argv.includes('--stdio')) {
  runStdio().catch((err) => {
    console.error('[IDE-MCP] Fatal stdio error:', err);
    process.exit(1);
  });
} else {
  runHttp().catch((err) => {
    console.error('[IDE-MCP] Fatal HTTP error:', err);
    process.exit(1);
  });
}
