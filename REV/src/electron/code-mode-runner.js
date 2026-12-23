'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execSync } = require('child_process');

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.turbo']);

const CODE_MODE_PROMPT_HINT = [
  '[REV CODE MODE ENABLED]',
  'Execute local workspace & REV 239-tool operations in ONE single ```rev-code ... ``` JavaScript block (batch all reads, searches, edits, and command runs together — do NOT split across many small turns).',
  'Core `rev` API:',
  '- rev.root: workspace root path',
  '- rev.list(rel=".") / rev.find(query, rel=".") / rev.read(rel, start=1, end=200) / rev.search(pattern, rel=".")',
  '- rev.edit(rel, target, replacement) / rev.write(rel, content) / rev.run(cmd, cwdRel=".")',
  '- rev.searchTools(query, limit=15): search all 239 REV tools (browser, ghidra, dnspy, pe, ce, x64dbg, youtube, etc.) -> [{ name, description, params }]',
  '- rev.callTool(name, args): execute any REV tool discovered via searchTools (await rev.callTool(...))',
  '- rev.screenshot(tabId?, selector?): capture a browser tab screenshot and attach the image directly into your chat so you can see it visually!',
  'Use console.log(...) or `return value;`. REV runs the block locally and sends [REV CODE MODE RESULT] back to you.',
  'Emit ```rev-code``` at most 1-2 times total (combine all steps into 1 script). When finished, reply normally without ```rev-code``` and end with DONE.',
].join('\n');

let sharedMcpPromise = null;
let cachedToolsList = null;

async function getUnifiedMcpClient() {
  if (sharedMcpPromise) return sharedMcpPromise;
  sharedMcpPromise = (async () => {
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const { createUnifiedServer } = require('../platform/mcp-gateway');

    const unified = createUnifiedServer({
      surface: 'all',
      name: 'rev-code-mode-client',
      version: '1.0.0',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'rev-code-mode', version: '1.0.0' });
    await Promise.all([unified.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  })();
  sharedMcpPromise.catch(() => {
    sharedMcpPromise = null;
  });
  return sharedMcpPromise;
}

function extractRevCodeBlocks(text) {
  const src = String(text || '');
  const blocks = [];
  const re = /```(?:rev-code|rev_code)\s*\r?\n([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(src)) !== null) {
    const code = String(m[1] || '').trim();
    if (code) blocks.push(code);
  }
  return blocks;
}

function resolveSafePath(rootDir, targetPath = '.') {
  const root = path.resolve(String(rootDir || process.cwd()));
  const rel = String(targetPath || '.').trim() || '.';
  const resolved = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(root, rel);
  const relCheck = path.relative(root, resolved);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`Access denied outside workspace root: ${targetPath}`);
  }
  return resolved;
}

function createRevApi(rootDir, { tabManager = null, pendingImages = [] } = {}) {
  const root = path.resolve(String(rootDir || process.cwd()));

  return {
    root,
    list(relPath = '.') {
      const dir = resolveSafePath(root, relPath);
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      return entries
        .filter((e) => !IGNORE_DIRS.has(e.name))
        .slice(0, 200)
        .map((e) => {
          let size = 0;
          if (e.isFile()) {
            try {
              size = fs.statSync(path.join(dir, e.name)).size;
            } catch {}
          }
          return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size };
        });
    },

    find(query = '', relPath = '.') {
      const startDir = resolveSafePath(root, relPath);
      const q = String(query || '').toLowerCase();
      const results = [];
      const walk = (dir) => {
        if (results.length >= 150) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (results.length >= 150) break;
          if (IGNORE_DIRS.has(e.name)) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            walk(full);
          } else {
            const rel = path.relative(root, full).replace(/\\/g, '/');
            if (!q || rel.toLowerCase().includes(q)) {
              results.push(rel);
            }
          }
        }
      };
      walk(startDir);
      return results;
    },

    read(relPath, startLine = 1, endLine = 200) {
      let target = relPath;
      let sLine = startLine;
      let eLine = endLine;
      if (typeof startLine === 'string' && !/^\d+$/.test(startLine.trim())) {
        target = path.isAbsolute(String(relPath)) ? relPath : path.join(startLine, String(relPath));
        sLine = 1;
        eLine = typeof endLine === 'number' ? endLine : 200;
      }
      const filePath = resolveSafePath(root, target);
      const raw = fs.readFileSync(filePath, 'utf8');
      const lines = raw.split(/\r?\n/);
      const s = Math.max(1, Number(sLine) || 1);
      const e = Math.min(lines.length, Math.max(s, Number(eLine) || s + 199));
      const slice = lines.slice(s - 1, e).join('\n');
      return `/* ${path.relative(root, filePath).replace(/\\/g, '/')} L${s}-L${e} of ${lines.length} */\n${slice}`;
    },

    search(pattern, relPath = '.') {
      const startDir = resolveSafePath(root, relPath);
      const needle = String(pattern || '');
      if (!needle) return [];
      const matches = [];
      const walk = (dir) => {
        if (matches.length >= 60) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (matches.length >= 60) break;
          if (IGNORE_DIRS.has(e.name)) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            walk(full);
          } else if (/\.(js|ts|jsx|tsx|json|md|html|css|py|yml|yaml|txt|env|bat|ps1)$/i.test(e.name)) {
            try {
              const stat = fs.statSync(full);
              if (stat.size > 512 * 1024) continue;
              const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
              const rel = path.relative(root, full).replace(/\\/g, '/');
              for (let i = 0; i < lines.length; i++) {
                if (lines[i].includes(needle)) {
                  matches.push({ file: rel, line: i + 1, text: lines[i].slice(0, 180) });
                  if (matches.length >= 60) break;
                }
              }
            } catch {}
          }
        }
      };
      walk(startDir);
      return matches;
    },

    edit(relPath, target, replacement) {
      const filePath = resolveSafePath(root, relPath);
      const cur = fs.readFileSync(filePath, 'utf8');
      const tgt = String(target ?? '');
      if (!tgt || !cur.includes(tgt)) {
        throw new Error(`Target text not found in ${relPath}`);
      }
      const next = cur.replace(tgt, String(replacement ?? ''));
      fs.writeFileSync(filePath, next, 'utf8');
      return { ok: true, file: path.relative(root, filePath).replace(/\\/g, '/') };
    },

    write(relPath, content) {
      const filePath = resolveSafePath(root, relPath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const data = String(content ?? '');
      fs.writeFileSync(filePath, data, 'utf8');
      return { ok: true, file: path.relative(root, filePath).replace(/\\/g, '/'), bytes: Buffer.byteLength(data, 'utf8') };
    },

    run(cmd, cwdRel = '.') {
      const cwd = resolveSafePath(root, cwdRel);
      const command = String(cmd || '').trim();
      if (!command) throw new Error('Empty command');
      try {
        const stdout = execSync(command, {
          cwd,
          encoding: 'utf8',
          timeout: 15000,
          maxBuffer: 512 * 1024,
          windowsHide: true,
        });
        return { ok: true, code: 0, stdout: String(stdout || '').slice(0, 6000), stderr: '' };
      } catch (err) {
        return {
          ok: false,
          code: typeof err?.status === 'number' ? err.status : 1,
          stdout: String(err?.stdout || '').slice(0, 3000),
          stderr: String(err?.stderr || err?.message || '').slice(0, 3000),
        };
      }
    },

    async searchTools(query = '', limit = 15) {
      const client = await getUnifiedMcpClient();
      if (!cachedToolsList) {
        const res = await client.listTools();
        cachedToolsList = Array.isArray(res?.tools) ? res.tools : [];
      }
      const q = String(query || '').trim().toLowerCase();
      const max = Math.max(1, Math.min(40, Number(limit) || 15));
      const terms = q.split(/\s+/).filter(Boolean);
      const hits = cachedToolsList.filter((t) => {
        if (terms.length === 0) return true;
        const hay = `${t.name} ${t.description || ''}`.toLowerCase();
        return terms.every((term) => hay.includes(term));
      });
      return hits.slice(0, max).map((t) => ({
        name: t.name,
        description: String(t.description || '').slice(0, 160),
        params: Object.keys(t.inputSchema?.properties || {}),
      }));
    },

    async callTool(name, args = {}) {
      const toolName = String(name || '').trim();
      if (!toolName) throw new Error('Tool name is required');
      const client = await getUnifiedMcpClient();
      const res = await client.callTool({ name: toolName, arguments: args || {} });
      const contents = Array.isArray(res?.content) ? res.content : [];
      const textParts = [];
      for (const c of contents) {
        if (c?.type === 'text' && c.text) {
          textParts.push(c.text);
        } else if (c?.type === 'image' && c.data) {
          pendingImages.push({ base64: c.data, mimeType: c.mimeType || 'image/png' });
          textParts.push(`[Image captured (${c.mimeType || 'image/png'}) and attached directly into your chat composer]`);
        }
      }
      const joined = textParts.join('\n');
      try {
        return JSON.parse(joined);
      } catch {
        return joined || res;
      }
    },

    async screenshot(tabId, selector) {
      if (!tabManager) {
        return await this.callTool('browser_screenshot', { tabId, selector });
      }
      const shot = await tabManager.screenshot({ tabId, selector, format: 'png' });
      if (shot?.base64) {
        pendingImages.push({ base64: shot.base64, mimeType: shot.mimeType || 'image/png' });
      }
      return {
        ok: true,
        attachedToChat: true,
        size: shot?.size || null,
        note: 'Screenshot attached directly into your chat input so you can inspect it visually.',
      };
    },
  };
}

async function runCodeModeBlock(code, { rootDir, tabManager = null, timeoutMs = 25000, maxOutputChars = 10000 } = {}) {
  const startedAt = Date.now();
  const logs = [];
  const pendingImages = [];
  const pushLog = (prefix, args) => {
    const line = args
      .map((a) => {
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a, null, 2);
        } catch {
          return String(a);
        }
      })
      .join(' ');
    logs.push(prefix ? `${prefix} ${line}` : line);
  };

  const sandboxConsole = {
    log: (...args) => pushLog('', args),
    info: (...args) => pushLog('[info]', args),
    warn: (...args) => pushLog('[warn]', args),
    error: (...args) => pushLog('[error]', args),
  };

  const revApi = createRevApi(rootDir, { tabManager, pendingImages });
  const context = vm.createContext({
    rev: revApi,
    console: sandboxConsole,
    JSON,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    setTimeout,
    clearTimeout,
  });

  const cleanCode = String(code || '').replace(/\u00a0/g, ' ');
  const wrapped = `(async () => {\n${cleanCode}\n})()`;
  try {
    const script = new vm.Script(wrapped, { filename: 'rev-code-mode.js' });
    const promise = script.runInContext(context, { timeout: timeoutMs });
    const result = await Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`Code Mode execution timed out after ${timeoutMs}ms`)), timeoutMs)),
    ]);

    let resultStr = '';
    if (result !== undefined) {
      resultStr = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    }
    const logsText = logs.join('\n');
    const combined = [
      logsText ? `[LOGS]\n${logsText}` : '',
      resultStr ? `[RETURN]\n${resultStr}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, maxOutputChars);

    return {
      ok: true,
      output: combined || '(executed with no output)',
      images: pendingImages,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const logsText = logs.join('\n');
    return {
      ok: false,
      error: err?.message || String(err),
      output: [logsText ? `[LOGS]\n${logsText}` : '', `[ERROR]\n${err?.message || String(err)}`]
        .filter(Boolean)
        .join('\n\n')
        .slice(0, maxOutputChars),
      images: pendingImages,
      durationMs: Date.now() - startedAt,
    };
  }
}

module.exports = {
  CODE_MODE_PROMPT_HINT,
  extractRevCodeBlocks,
  resolveSafePath,
  runCodeModeBlock,
};
