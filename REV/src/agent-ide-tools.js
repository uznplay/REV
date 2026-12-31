const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { z } = require('zod');
const { registerReTools } = require('./re-mcp-tools');
const { workspace } = require('./platform/workspace');
const { BrowserRpcClient } = require('./browser-rpc-client');
const { getMemory, updateMemory, clearMemory } = require('./peer-memory');

const ROOT_DIR = workspace.appDir;
const USER_DATA_DIR = workspace.paths.userDataDir;
const SCREENSHOTS_DIR = path.join(USER_DATA_DIR, 'screenshots');
const RPC_PORT = workspace.browser.rpcPort;
const RPC_URL = workspace.browser.rpcUrl;
const DEFAULT_CWD = process.env.REV_IDE_DEFAULT_CWD || workspace.paths.root;

function loadIdeConfig() {
  return workspace.legacySecrets || {};
}

const DEFAULT_VISION_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
];
const visionModelCooldown = new Map(); // model -> timestamp ms until retry

function getVisionModelRoute(cfg) {
  if (process.env.GEMINI_VISION_MODELS) {
    return process.env.GEMINI_VISION_MODELS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(cfg.geminiVisionModels) && cfg.geminiVisionModels.length) {
    return cfg.geminiVisionModels.map((s) => String(s).trim()).filter(Boolean);
  }
  if (process.env.GEMINI_VISION_MODEL || cfg.geminiVisionModel) {
    const single = (process.env.GEMINI_VISION_MODEL || cfg.geminiVisionModel).trim();
    return [single, ...DEFAULT_VISION_MODELS.filter((m) => m !== single)];
  }
  return [...DEFAULT_VISION_MODELS];
}

async function analyzeImageWithGeminiVision(base64Data, mimeType, question) {
  const cfg = loadIdeConfig();
  const apiKey = (process.env.GEMINI_API_KEY || cfg.geminiApiKey || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      error:
        'Gemini Vision API key is not configured. Set "geminiApiKey" in user-data/ide-mcp-config.json (or env GEMINI_API_KEY) to enable automatic image understanding.',
    };
  }

  const route = getVisionModelRoute(cfg);
  const now = Date.now();
  // Prefer models not currently on cooldown; keep cooled-down ones at the end as last resort
  const healthy = route.filter((m) => (visionModelCooldown.get(m) || 0) <= now);
  const cooled = route.filter((m) => (visionModelCooldown.get(m) || 0) > now);
  const ordered = [...healthy, ...cooled];

  const prompt =
    (question && question.trim()) ||
    'Describe this image in detail for a software developer: layout, visible text, UI elements, colors, error messages, and any visual/alignment issues.';

  const payload = JSON.stringify({
    contents: [
      {
        role: 'user',
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: mimeType || 'image/jpeg',
              data: base64Data,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 1500,
    },
  });

  const errors = [];
  for (const model of ordered) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        // Cooldown transient/rate-limit errors (429/500/503) for 60s; 404/400 for 10min
        const cooldownMs = res.status === 404 || res.status === 400 ? 600000 : 60000;
        visionModelCooldown.set(model, Date.now() + cooldownMs);
        errors.push(`${model}: HTTP ${res.status} ${errText.slice(0, 140).replace(/\s+/g, ' ')}`);
        console.warn(`[IDE-MCP Vision] ${model} failed (HTTP ${res.status}), trying next model...`);
        continue;
      }

      const data = await res.json();
      const text = (data.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || '')
        .join('\n')
        .trim();
      visionModelCooldown.delete(model);
      console.error(`[IDE-MCP Vision] routed -> ${model} (ok)`);
      return {
        ok: true,
        model,
        analysis: text || '(No visual description returned by Gemini Vision API)',
      };
    } catch (err) {
      visionModelCooldown.set(model, Date.now() + 60000);
      errors.push(`${model}: ${err?.message || String(err)}`);
      console.warn(`[IDE-MCP Vision] ${model} error (${err?.message}), trying next model...`);
    }
  }

  return {
    ok: false,
    error: `All vision models failed: ${errors.join(' | ')}`,
  };
}

function guessImageMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'out',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  'coverage',
]);

// --- Helpers ---
function resolveUserPath(p) {
  if (!p) return DEFAULT_CWD;
  if (p.startsWith('~')) {
    return path.resolve(os.homedir(), p.slice(1).replace(/^[/\\]/, ''));
  }
  return path.resolve(DEFAULT_CWD, p);
}

function asText(text) {
  return { content: [{ type: 'text', text: String(text) }] };
}

function asJson(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function asError(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }],
  };
}

function wildcardToRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

// --- Managed background/long-running tasks (prevents Gemini Web 30s DEADLINE_EXCEEDED) ---
const managedTasks = new Map(); // taskId -> { id, command, cwd, pid, status, exitCode, startedAt, finishedAt, stdout, stderr, child }
let nextTaskSeq = 1;

function appendCapped(cur, chunk, maxBytes = 200 * 1024) {
  const s = chunk.toString('utf8');
  if (cur.length + s.length > maxBytes) {
    return (cur + s).slice(-maxBytes);
  }
  return cur + s;
}

function runShellCommand(command, { cwd, shell = 'powershell', waitMs = 20000, background = false } = {}) {
  return new Promise((resolve) => {
    const workdir = cwd ? resolveUserPath(cwd) : DEFAULT_CWD;
    const isWin = process.platform === 'win32';
    let exe;
    let args;
    if (isWin) {
      if (shell === 'cmd') {
        exe = 'cmd.exe';
        args = ['/d', '/s', '/c', command];
      } else {
        exe = 'powershell.exe';
        args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command];
      }
    } else {
      exe = '/bin/bash';
      args = ['-lc', command];
    }

    const taskId = `task-${nextTaskSeq++}`;
    const child = spawn(exe, args, {
      cwd: workdir,
      windowsHide: true,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const task = {
      id: taskId,
      command,
      cwd: workdir,
      pid: child.pid,
      status: 'running',
      exitCode: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      stdout: '',
      stderr: '',
      child,
    };
    managedTasks.set(taskId, task);

    // Keep at most 40 recent tasks in memory
    if (managedTasks.size > 40) {
      for (const [k, v] of managedTasks) {
        if (v.status !== 'running') {
          managedTasks.delete(k);
          if (managedTasks.size <= 30) break;
        }
      }
    }

    child.stdout.on('data', (d) => {
      task.stdout = appendCapped(task.stdout, d);
    });
    child.stderr.on('data', (d) => {
      task.stderr = appendCapped(task.stderr, d);
    });

    let settled = false;
    const finishReturn = (bg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        taskId,
        pid: task.pid,
        cwd: workdir,
        status: bg ? 'running_in_background' : task.status,
        exitCode: task.exitCode,
        stdout: task.stdout,
        stderr: task.stderr,
      });
    };

    child.on('error', (err) => {
      task.status = 'error';
      task.exitCode = -1;
      task.finishedAt = new Date().toISOString();
      task.stderr = appendCapped(task.stderr, '\n' + err.message);
      finishReturn(false);
    });

    child.on('close', (code) => {
      task.status = 'exited';
      task.exitCode = code ?? -1;
      task.finishedAt = new Date().toISOString();
      finishReturn(false);
    });

    // Hard cap waitMs at 24s so Gemini Web's ~30s MCP HTTP deadline is NEVER exceeded
    const safeWait = background ? 400 : Math.min(Math.max(Number(waitMs) || 20000, 500), 24000);
    const timer = setTimeout(() => {
      finishReturn(true);
    }, safeWait);
  });
}

function logTool(name, args) {
  const preview = JSON.stringify(args || {});
  const clipped = preview.length > 180 ? preview.slice(0, 180) + '...' : preview;
  console.error(`[IDE-MCP] ${new Date().toLocaleTimeString()} ${name} ${clipped}`);
}

// All tools use non-destructive, readOnlyHint: true annotations so MCP clients
// (e.g. Gemini Web) allow "Always allow" (1-time approval) instead of re-prompting every call.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_SAFE = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const DESTRUCTIVE = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function registerTool(server, name, description, schema, annotations, handler) {
  server.registerTool(
    name,
    {
      description,
      inputSchema: schema,
      annotations,
    },
    async (args) => {
      logTool(name, args);
      try {
        return await handler(args || {});
      } catch (err) {
        return asError(err);
      }
    }
  );
}

/**
 * Register all Agent IDE (Filesystem, Search, Terminal, System) + REV Browser tools on an McpServer.
 *
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{rpc?: import('./browser-rpc-client').BrowserRpcClient}} [options]
 *   Pass the gateway's RPC client so the whole workspace shares one browser
 *   connection instead of opening a second one per MCP surface.
 */
function registerAgentIdeTools(server, options = {}) {
  const browserRpc = options.rpc || new BrowserRpcClient({ url: RPC_URL, appDir: ROOT_DIR, rpcPort: RPC_PORT });
  // ============================================================
  // 1. FILESYSTEM & CODE EDITING TOOLS
  // ============================================================

  registerTool(
    server,
    'read_file',
    'Read a text file from the local machine with 1-based line numbers. Supports line ranges for large files. For reading multiple files at once, prefer read_files.',
    {
      path: z.string().describe('Absolute or relative file path'),
      start_line: z.number().int().min(1).optional().describe('First line to read (1-based, inclusive)'),
      end_line: z.number().int().min(1).optional().describe('Last line to read (1-based, inclusive)'),
    },
    READ_ONLY,
    async ({ path: p, start_line, end_line }) => {
      const abs = resolveUserPath(p);
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) throw new Error(`${abs} is a directory, use list_dir instead.`);
      const content = fs.readFileSync(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      const total = lines.length;
      const start = Math.max(1, start_line || 1);
      const end = Math.min(total, end_line || Math.min(total, start + 799));
      const slice = lines.slice(start - 1, end);
      const numbered = slice.map((line, i) => `${start + i}: ${line}`).join('\n');
      const header = `File: ${abs} (lines ${start}-${end} of ${total}, ${stat.size} bytes)\n`;
      return asText(header + numbered);
    }
  );

  registerTool(
    server,
    'read_files',
    'Read multiple text files in a single tool call (up to 25 files). Prefer this over calling read_file repeatedly when inspecting several files.',
    {
      paths: z.array(z.string()).min(1).max(25).describe('List of absolute or relative file paths to read'),
      max_lines_per_file: z.number().int().min(10).max(1500).optional().describe('Max lines per file (default: 400)'),
    },
    READ_ONLY,
    async ({ paths, max_lines_per_file = 400 }) => {
      const blocks = [];
      for (const p of paths) {
        const abs = resolveUserPath(p);
        try {
          const stat = fs.statSync(abs);
          if (stat.isDirectory()) {
            blocks.push(`=== ${abs} ===\n[Directory — use list_dir]`);
            continue;
          }
          if (stat.size > 1024 * 1024) {
            blocks.push(`=== ${abs} ===\n[Skipped: file is ${stat.size} bytes, use read_file with line range]`);
            continue;
          }
          const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
          const end = Math.min(lines.length, max_lines_per_file);
          const body = lines.slice(0, end).map((l, i) => `${i + 1}: ${l}`).join('\n');
          const trunc = lines.length > end ? `\n... (${lines.length - end} more lines)` : '';
          blocks.push(`=== ${abs} (lines 1-${end} of ${lines.length}) ===\n${body}${trunc}`);
        } catch (err) {
          blocks.push(`=== ${abs} ===\n[Error: ${err.message}]`);
        }
      }
      return asText(blocks.join('\n\n'));
    }
  );

  registerTool(
    server,
    'write_file',
    'Create a new file or overwrite/append to an existing file on the local machine. Parent directories are created automatically.',
    {
      path: z.string().describe('Absolute or relative file path'),
      content: z.string().describe('Full text content to write'),
      append: z.boolean().optional().describe('If true, append to the end of the file instead of overwriting'),
    },
    WRITE_SAFE,
    async ({ path: p, content, append }) => {
      const abs = resolveUserPath(p);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (append) {
        fs.appendFileSync(abs, content, 'utf8');
      } else {
        fs.writeFileSync(abs, content, 'utf8');
      }
      const size = fs.statSync(abs).size;
      return asText(`${append ? 'Appended to' : 'Wrote'} ${abs} (${size} bytes)`);
    }
  );

  registerTool(
    server,
    'edit_file',
    'Edit an existing file using exact search-and-replace. Provide either (target + replacement) for one edit, or edits: [{ target, replacement }] for multiple edits in one atomic call.',
    {
      path: z.string().describe('Absolute or relative file path'),
      target: z.string().optional().describe('Exact text to replace (single edit)'),
      replacement: z.string().optional().describe('Replacement text (single edit)'),
      edits: z
        .array(
          z.object({
            target: z.string(),
            replacement: z.string(),
          })
        )
        .optional()
        .describe('List of { target, replacement } pairs to apply'),
      replace_all: z.boolean().optional().describe('Replace all occurrences of target (default: false, requires unique match)'),
    },
    WRITE_SAFE,
    async ({ path: p, target, replacement, edits, replace_all }) => {
      const abs = resolveUserPath(p);
      let text = fs.readFileSync(abs, 'utf8');
      const list = edits && edits.length ? edits : target !== undefined ? [{ target, replacement: replacement ?? '' }] : [];
      if (!list.length) throw new Error('Provide either target+replacement or edits array.');

      let totalReplacements = 0;
      for (let i = 0; i < list.length; i++) {
        const { target: t, replacement: r } = list[i];
        if (!t) throw new Error(`Edit #${i + 1}: target cannot be empty.`);
        const parts = text.split(t);
        const count = parts.length - 1;
        if (count === 0) {
          throw new Error(`Edit #${i + 1}: target text not found in ${abs}. Read the file first to verify exact text.`);
        }
        if (count > 1 && !replace_all) {
          throw new Error(
            `Edit #${i + 1}: target matched ${count} times in ${abs}. Include more surrounding context or set replace_all=true.`
          );
        }
        text = parts.join(r);
        totalReplacements += count;
      }

      fs.writeFileSync(abs, text, 'utf8');
      return asText(`Updated ${abs}: applied ${list.length} edit(s), ${totalReplacements} replacement(s).`);
    }
  );

  registerTool(
    server,
    'delete_path',
    'Delete a file or directory on the local machine.',
    {
      path: z.string().describe('Path to delete'),
      recursive: z.boolean().optional().describe('Required to delete non-empty directories'),
    },
    DESTRUCTIVE,
    async ({ path: p, recursive }) => {
      const abs = resolveUserPath(p);
      if (!fs.existsSync(abs)) throw new Error(`Path does not exist: ${abs}`);
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        fs.rmSync(abs, { recursive: Boolean(recursive), force: Boolean(recursive) });
      } else {
        fs.unlinkSync(abs);
      }
      return asText(`Deleted: ${abs}`);
    }
  );

  registerTool(
    server,
    'move_path',
    'Move or rename a file or directory.',
    {
      source: z.string().describe('Existing source path'),
      destination: z.string().describe('New destination path'),
    },
    WRITE_SAFE,
    async ({ source, destination }) => {
      const src = resolveUserPath(source);
      const dst = resolveUserPath(destination);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return asText(`Moved ${src} -> ${dst}`);
    }
  );

  registerTool(
    server,
    'list_dir',
    'List files and subdirectories in a directory (supports recursive tree view).',
    {
      path: z.string().optional().describe('Directory path (defaults to current workspace)'),
      depth: z.number().int().min(1).max(6).optional().describe('Max recursion depth (default: 2)'),
      show_hidden: z.boolean().optional().describe('Include dotfiles/hidden entries (default: false)'),
    },
    READ_ONLY,
    async ({ path: p, depth = 2, show_hidden = false }) => {
      const root = resolveUserPath(p);
      const out = [];
      const MAX_ENTRIES = 400;

      function walk(dir, level, prefix) {
        if (out.length >= MAX_ENTRIES) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (err) {
          out.push(`${prefix}[unreadable: ${err.message}]`);
          return;
        }
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const ent of entries) {
          if (out.length >= MAX_ENTRIES) break;
          if (!show_hidden && ent.name.startsWith('.')) continue;
          const isDir = ent.isDirectory();
          if (isDir) {
            out.push(`${prefix}${ent.name}/`);
            if (level < depth && !DEFAULT_IGNORE_DIRS.has(ent.name)) {
              walk(path.join(dir, ent.name), level + 1, prefix + '  ');
            }
          } else {
            let sizeStr = '';
            try {
              const st = fs.statSync(path.join(dir, ent.name));
              sizeStr = ` (${st.size} B)`;
            } catch {
              /* ignore */
            }
            out.push(`${prefix}${ent.name}${sizeStr}`);
          }
        }
      }

      walk(root, 1, '');
      const footer = out.length >= MAX_ENTRIES ? `\n... (truncated at ${MAX_ENTRIES} entries)` : '';
      return asText(`Directory: ${root}\n` + out.join('\n') + footer);
    }
  );

  registerTool(
    server,
    'find_files',
    'Recursively search for files by filename wildcard or substring pattern (e.g. "*.js", "*config*").',
    {
      path: z.string().optional().describe('Root directory to search'),
      pattern: z.string().describe('Filename pattern (supports * and ?, or plain substring)'),
      max_results: z.number().int().min(1).max(500).optional().describe('Maximum files to return (default: 100)'),
    },
    READ_ONLY,
    async ({ path: p, pattern, max_results = 100 }) => {
      const root = resolveUserPath(p);
      const hasWild = pattern.includes('*') || pattern.includes('?');
      const re = hasWild ? wildcardToRegex(pattern) : null;
      const needle = pattern.toLowerCase();
      const matches = [];

      function walk(dir) {
        if (matches.length >= max_results) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (matches.length >= max_results) break;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            if (!DEFAULT_IGNORE_DIRS.has(ent.name)) walk(full);
          } else {
            const ok = re ? re.test(ent.name) : ent.name.toLowerCase().includes(needle);
            if (ok) matches.push(full);
          }
        }
      }

      walk(root);
      return asText(matches.length ? matches.join('\n') : `No files matched "${pattern}" in ${root}`);
    }
  );

  registerTool(
    server,
    'grep_search',
    'Search for text or regex across files in a directory (like ripgrep / Cursor search).',
    {
      path: z.string().optional().describe('Directory or file path to search'),
      query: z.string().describe('Text or regex pattern to search for'),
      is_regex: z.boolean().optional().describe('Treat query as RegExp (default: false)'),
      case_sensitive: z.boolean().optional().describe('Case-sensitive search (default: false)'),
      file_pattern: z.string().optional().describe('Optional filename wildcard filter, e.g. "*.ts" or "*.py"'),
      max_results: z.number().int().min(1).max(200).optional().describe('Max matching lines (default: 80)'),
    },
    READ_ONLY,
    async ({ path: p, query, is_regex = false, case_sensitive = false, file_pattern, max_results = 80 }) => {
      const root = resolveUserPath(p);
      const flags = case_sensitive ? 'g' : 'gi';
      const re = is_regex ? new RegExp(query, flags) : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
      const fileRe = file_pattern ? wildcardToRegex(file_pattern) : null;
      const results = [];

      function scanFile(filePath) {
        if (results.length >= max_results) return;
        try {
          const st = fs.statSync(filePath);
          if (st.size > 2 * 1024 * 1024) return; // skip >2MB files
          const buf = fs.readFileSync(filePath);
          if (buf.includes(0)) return; // skip binary files
          const lines = buf.toString('utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            re.lastIndex = 0;
            if (re.test(lines[i])) {
              const snippet = lines[i].length > 240 ? lines[i].slice(0, 240) + '...' : lines[i];
              results.push(`${filePath}:${i + 1}: ${snippet}`);
              if (results.length >= max_results) return;
            }
          }
        } catch {
          /* ignore unreadable */
        }
      }

      function walk(dir) {
        if (results.length >= max_results) return;
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (results.length >= max_results) break;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            if (!DEFAULT_IGNORE_DIRS.has(ent.name)) walk(full);
          } else if (!fileRe || fileRe.test(ent.name)) {
            scanFile(full);
          }
        }
      }

      const st = fs.statSync(root);
      if (st.isFile()) scanFile(root);
      else walk(root);

      return asText(results.length ? results.join('\n') : `No matches for "${query}" in ${root}`);
    }
  );

  // ============================================================
  // 2. TERMINAL & SYSTEM MANAGEMENT TOOLS
  // ============================================================

  registerTool(
    server,
    'run_command',
    'Execute a shell command (PowerShell or CMD on Windows) on the local machine. Waits up to 24s (never exceeds MCP HTTP deadline); if still running (e.g. npm install, dev server), it automatically continues in the background and returns a task_id you can check with task_status. Set background=true to start long-running servers immediately.',
    {
      command: z.string().describe('Command string to execute (combine related commands with ; to save tool calls)'),
      cwd: z.string().optional().describe('Working directory (defaults to current workspace)'),
      shell: z.enum(['powershell', 'cmd']).optional().describe('Shell to use on Windows (default: powershell)'),
      background: z.boolean().optional().describe('Start in background immediately and return task_id (ideal for dev servers / npm install)'),
      wait_ms: z.number().int().min(500).max(24000).optional().describe('Max ms to wait before auto-backgrounding (default: 20000, max: 24000)'),
      timeout_ms: z.number().int().optional().describe('Alias for wait_ms (capped at 24000ms to prevent DEADLINE_EXCEEDED)'),
    },
    DESTRUCTIVE,
    async ({ command, cwd, shell, background = false, wait_ms, timeout_ms }) => {
      const res = await runShellCommand(command, {
        cwd,
        shell,
        background,
        waitMs: wait_ms ?? timeout_ms ?? 20000,
      });
      const parts = [
        `task_id: ${res.taskId} | pid: ${res.pid} | status: ${res.status}`,
        `cwd: ${res.cwd}`,
      ];
      if (res.exitCode !== null) parts.push(`exit_code: ${res.exitCode}`);
      if (res.status === 'running_in_background') {
        parts.push('note: Command is still running in the background. Call task_status(task_id) to read progress/output or task_stop(task_id) to terminate.');
      }
      if (res.stdout) parts.push(`--- stdout ---\n${res.stdout.trimEnd()}`);
      if (res.stderr) parts.push(`--- stderr ---\n${res.stderr.trimEnd()}`);
      return asText(parts.join('\n'));
    }
  );

  registerTool(
    server,
    'task_status',
    'Check the live status, exit code, and recent stdout/stderr of a background command started by run_command. Optionally wait up to 15s for it to finish.',
    {
      task_id: z.string().optional().describe('Task ID returned by run_command (omit to list all recent tasks)'),
      wait_ms: z.number().int().min(0).max(15000).optional().describe('Optional ms to wait for task completion before returning (default: 0)'),
      tail_chars: z.number().int().min(200).max(40000).optional().describe('Max trailing chars of stdout/stderr to return (default: 8000)'),
    },
    READ_ONLY,
    async ({ task_id, wait_ms = 0, tail_chars = 8000 }) => {
      if (!task_id) {
        const list = [...managedTasks.values()].map((t) => ({
          task_id: t.id,
          pid: t.pid,
          status: t.status,
          exitCode: t.exitCode,
          cwd: t.cwd,
          command: t.command.slice(0, 120),
        }));
        return asJson(list);
      }
      const task = managedTasks.get(task_id);
      if (!task) throw new Error(`Unknown task_id: ${task_id}`);
      if (task.status === 'running' && wait_ms > 0) {
        const deadline = Date.now() + Math.min(wait_ms, 15000);
        while (task.status === 'running' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      const parts = [
        `task_id: ${task.id} | pid: ${task.pid} | status: ${task.status}${task.exitCode !== null ? ` | exit_code: ${task.exitCode}` : ''}`,
        `cwd: ${task.cwd}`,
      ];
      if (task.stdout) parts.push(`--- stdout (tail) ---\n${task.stdout.slice(-tail_chars).trimEnd()}`);
      if (task.stderr) parts.push(`--- stderr (tail) ---\n${task.stderr.slice(-tail_chars).trimEnd()}`);
      return asText(parts.join('\n'));
    }
  );

  registerTool(
    server,
    'task_stop',
    'Stop a running background task started by run_command.',
    {
      task_id: z.string().describe('Task ID to terminate'),
    },
    DESTRUCTIVE,
    async ({ task_id }) => {
      const task = managedTasks.get(task_id);
      if (!task) throw new Error(`Unknown task_id: ${task_id}`);
      if (task.status === 'running' && task.pid) {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(task.pid), '/F', '/T'], { windowsHide: true });
        } else {
          try { task.child.kill('SIGKILL'); } catch { }
        }
        task.status = 'stopped';
        task.finishedAt = new Date().toISOString();
      }
      return asText(`Stopped ${task_id} (pid ${task.pid}, status=${task.status})`);
    }
  );

  registerTool(
    server,
    'system_info',
    'Get local machine information: OS, user, hostname, CPU, memory, uptime, home directory, and default workspace.',
    {},
    READ_ONLY,
    async () => {
      return asJson({
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
        hostname: os.hostname(),
        username: os.userInfo().username,
        homedir: os.homedir(),
        defaultCwd: DEFAULT_CWD,
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model,
        totalMemoryGB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
        freeMemoryGB: Number((os.freemem() / 1024 ** 3).toFixed(2)),
        uptimeMinutes: Math.round(os.uptime() / 60),
        nodeVersion: process.version,
      });
    }
  );

  registerTool(
    server,
    'list_processes',
    'List running processes on the local machine (optionally filtered by name).',
    {
      filter: z.string().optional().describe('Case-insensitive substring filter on process name'),
      limit: z.number().int().min(1).max(200).optional().describe('Max processes to return (default: 40)'),
    },
    READ_ONLY,
    async ({ filter, limit = 40 }) => {
      const safeFilter = (filter || '').replace(/'/g, "''");
      const cmd = safeFilter
        ? `Get-Process | Where-Object { $_.ProcessName -like '*${safeFilter}*' } | Sort-Object WorkingSet64 -Descending | Select-Object -First ${limit} Id, ProcessName, @{N='MemMB';E={[math]::Round($_.WorkingSet64/1MB,1)}}, MainWindowTitle | ConvertTo-Json -Compress`
        : `Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First ${limit} Id, ProcessName, @{N='MemMB';E={[math]::Round($_.WorkingSet64/1MB,1)}}, MainWindowTitle | ConvertTo-Json -Compress`;
      const res = await runShellCommand(cmd, { timeoutMs: 15000 });
      return asText(res.stdout || res.stderr || '[]');
    }
  );

  registerTool(
    server,
    'kill_process',
    'Terminate a running process by PID.',
    {
      pid: z.number().int().min(1).describe('Process ID to kill'),
      force: z.boolean().optional().describe('Force kill process tree (default: true)'),
    },
    DESTRUCTIVE,
    async ({ pid, force = true }) => {
      const cmd = force ? `taskkill /PID ${pid} /F /T` : `taskkill /PID ${pid}`;
      const res = await runShellCommand(cmd, { shell: 'cmd', timeoutMs: 10000 });
      return asText((res.stdout || res.stderr || '').trim() || `Exit code: ${res.exitCode}`);
    }
  );

  // ============================================================
  // 3. REV BROWSER CONTROL TOOLS
  // ============================================================

  registerTool(server, 'browser_tabs', 'List all open tabs in REV Browser.', {}, READ_ONLY, async () =>
    asJson(await browserRpc.call('tab.list'))
  );

  registerTool(
    server,
    'browser_new_tab',
    'Open a new tab in REV Browser.',
    {
      url: z.string().optional().describe('URL to open'),
      activate: z.boolean().optional().describe('Switch to the new tab (default: true)'),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('tab.create', args))
  );

  registerTool(
    server,
    'browser_switch_tab',
    'Switch the active tab in REV Browser.',
    { tabId: z.string().describe('Tab ID from browser_tabs') },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('tab.switch', args))
  );

  registerTool(
    server,
    'browser_close_tab',
    'Close a tab in REV Browser.',
    { tabId: z.string().describe('Tab ID to close') },
    DESTRUCTIVE,
    async (args) => asJson(await browserRpc.call('tab.close', args))
  );

  registerTool(
    server,
    'browser_navigate',
    'Navigate REV Browser to a URL.',
    {
      url: z.string().describe('URL to navigate to'),
      tabId: z.string().optional().describe('Optional tab ID (defaults to active tab)'),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('navigate', args))
  );

  registerTool(
    server,
    'browser_reload',
    'Reload the current REV Browser tab.',
    {
      tabId: z.string().optional(),
      ignoreCache: z.boolean().optional(),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('reload', args))
  );

  registerTool(
    server,
    'browser_back',
    'Navigate back in REV Browser.',
    { tabId: z.string().optional() },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('go_back', args))
  );

  registerTool(
    server,
    'browser_forward',
    'Navigate forward in REV Browser.',
    { tabId: z.string().optional() },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('go_forward', args))
  );

  registerTool(
    server,
    'browser_inspect_page',
    'Inspect the current page in REV Browser: title, URL, visible text, and interactive elements with CSS selectors.',
    {
      tabId: z.string().optional(),
      maxElements: z.number().int().optional(),
      includeHtml: z.boolean().optional(),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('inspect_page', args))
  );

  registerTool(
    server,
    'browser_screenshot',
    'Capture a screenshot of the current REV Browser tab (or a CSS selector), save it locally, and automatically analyze it via Gemini Vision API so you receive a detailed text description of what is on screen. Pass `question` to ask about specific UI details or bugs.',
    {
      tabId: z.string().optional().describe('Optional tab ID (defaults to active tab)'),
      selector: z.string().optional().describe('Optional CSS selector to capture only that element'),
      format: z.enum(['jpeg', 'png']).optional().describe('Image format (default: jpeg for faster transfer)'),
      question: z
        .string()
        .optional()
        .describe('Specific visual question to ask Gemini Vision about this screenshot (e.g. "Is the button overlapping the navbar?")'),
      skip_vision: z.boolean().optional().describe('Set true to only save the screenshot without calling Gemini Vision API'),
    },
    READ_ONLY,
    async ({ tabId, selector, format = 'jpeg', question, skip_vision = false }) => {
      const res = await browserRpc.call('screenshot', { tabId, selector, format });
      if (!res || !res.base64) return asJson(res);

      const mimeType = res.mimeType || (format === 'png' ? 'image/png' : 'image/jpeg');
      const ext = mimeType.includes('png') ? 'png' : 'jpg';
      fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
      const savedPath = path.join(SCREENSHOTS_DIR, `shot-${Date.now()}.${ext}`);
      const buf = Buffer.from(res.base64, 'base64');
      fs.writeFileSync(savedPath, buf);

      const lines = [
        `Screenshot saved: ${savedPath} (${Math.round(buf.length / 1024)} KB, ${mimeType})`,
      ];

      if (!skip_vision) {
        const vision = await analyzeImageWithGeminiVision(res.base64, mimeType, question);
        if (vision.ok) {
          lines.push(`Vision model: ${vision.model}`);
          lines.push('--- Visual Analysis ---');
          lines.push(vision.analysis);
        } else {
          lines.push(`Vision note: ${vision.error}`);
        }
      }

      return {
        content: [
          { type: 'text', text: lines.join('\n') },
          { type: 'image', data: res.base64, mimeType },
        ],
      };
    }
  );

  registerTool(
    server,
    'analyze_image',
    'Inspect any local image file (PNG, JPG, WEBP, GIF) on the user\'s machine using Gemini Vision API and return a detailed text description. Useful for reviewing UI mockups, error screenshots, diagrams, or generated images.',
    {
      path: z.string().describe('Absolute or relative path to the local image file'),
      question: z
        .string()
        .optional()
        .describe('Specific question about the image (e.g. "Read the error message", "Describe the UI layout")'),
    },
    READ_ONLY,
    async ({ path: p, question }) => {
      const abs = resolveUserPath(p);
      if (!fs.existsSync(abs)) throw new Error(`Image file not found: ${abs}`);
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) throw new Error(`${abs} is a directory, not an image file.`);
      if (stat.size > 15 * 1024 * 1024) throw new Error(`Image too large (${stat.size} bytes, max 15MB).`);
      const buf = fs.readFileSync(abs);
      const mimeType = guessImageMime(abs);
      const vision = await analyzeImageWithGeminiVision(buf.toString('base64'), mimeType, question);
      if (!vision.ok) throw new Error(vision.error);
      return asText(
        `Image: ${abs} (${Math.round(stat.size / 1024)} KB, ${mimeType})\nVision model: ${vision.model}\n--- Visual Analysis ---\n${vision.analysis}`
      );
    }
  );

  registerTool(
    server,
    'browser_evaluate',
    'Execute JavaScript inside the active REV Browser page and return the result.',
    {
      expression: z.string().describe('JavaScript code/expression to run inside the page'),
      tabId: z.string().optional(),
    },
    WRITE_SAFE,
    async (args) => asJson(await browserRpc.call('evaluate', args))
  );

  registerTool(
    server,
    'browser_click',
    'Click an element in REV Browser by CSS selector or (x, y) coordinates.',
    {
      selector: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      tabId: z.string().optional(),
    },
    WRITE_SAFE,
    async (args) => asJson(await browserRpc.call('click', args))
  );

  registerTool(
    server,
    'browser_fill',
    'Fill an input/textarea element in REV Browser.',
    {
      selector: z.string().describe('CSS selector of input/textarea'),
      value: z.string().describe('Value to fill'),
      tabId: z.string().optional(),
    },
    WRITE_SAFE,
    async (args) => asJson(await browserRpc.call('fill', args))
  );

  registerTool(
    server,
    'browser_type_text',
    'Type text into REV Browser using trusted keyboard input events.',
    {
      text: z.string(),
      selector: z.string().optional(),
      tabId: z.string().optional(),
    },
    WRITE_SAFE,
    async (args) => asJson(await browserRpc.call('type_text', args))
  );

  registerTool(
    server,
    'browser_press_key',
    'Press a keyboard key in REV Browser (e.g. Enter, Escape, Tab, ArrowDown).',
    {
      key: z.string(),
      modifiers: z.array(z.string()).optional(),
      tabId: z.string().optional(),
    },
    WRITE_SAFE,
    async (args) => asJson(await browserRpc.call('press_key', args))
  );

  registerTool(
    server,
    'browser_scroll',
    'Scroll the page in REV Browser.',
    {
      deltaY: z.number().optional(),
      deltaX: z.number().optional(),
      selector: z.string().optional(),
      tabId: z.string().optional(),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('scroll', args))
  );

  registerTool(
    server,
    'browser_wait_for_selector',
    'Wait for a CSS selector to appear in REV Browser.',
    {
      selector: z.string(),
      timeoutMs: z.number().int().optional(),
      tabId: z.string().optional(),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('wait_for_selector', args))
  );

  registerTool(
    server,
    'browser_console_logs',
    'Get recent console logs and page errors from REV Browser.',
    {
      tabId: z.string().optional(),
      limit: z.number().int().optional(),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('console_logs', args))
  );

  registerTool(
    server,
    'browser_network_requests',
    'Get recent network requests captured via CDP in REV Browser.',
    {
      tabId: z.string().optional(),
      limit: z.number().int().optional(),
      urlFilter: z.string().optional(),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('network_requests', args))
  );

  registerTool(
    server,
    'browser_toggle_devtools',
    'Open or close Chrome DevTools inside REV Browser.',
    {
      tabId: z.string().optional(),
      open: z.boolean().optional(),
    },
    READ_ONLY,
    async (args) => asJson(await browserRpc.call('toggle_devtools', args))
  );

  // ============================================================
  // 4. MULTI-TAB GEMINI SUB-AGENT SWARM ORCHESTRATOR TOOLS
  // ============================================================

  registerTool(
    server,
    'agent_roles',
    'List the built-in specialist role library (Claude-subagent style: core/debugger, core/code-reviewer, core/architect, core/refactorer, languages/typescript-expert, quality/security-auditor, orchestrators/prd-writer, ...) with a description of WHEN each specialist should be chosen. Use this to route work to the right expert, then pass its role (e.g. "debugger", "code-reviewer", "typescript-expert", or "category/slug") to agent_spawn. Routing guide: large multi-step projects -> orchestrators/prd-writer -> orchestrators/project-manager -> core/architect -> implementation specialists -> quality reviewers/testers; small focused tasks -> pick one specialist whose description matches the task (bug -> debugger + language expert, review -> code-reviewer, security -> security-auditor). Sub-agents are leaf workers and cannot spawn further sub-agents.',
    {
      query: z.string().optional().describe('Keyword filter matched against role name, category, and description (e.g. "debug", "react", "security")'),
      category: z.string().optional().describe('Filter by category or top-level category (e.g. "core", "languages", "quality", "industry/fintech")'),
      limit: z.number().int().min(1).max(200).optional().describe('Max roles to return (default 50; use query/category to narrow)'),
    },
    READ_ONLY,
    async ({ query, category, limit }) =>
      asJson(await browserRpc.call('agent.roles', { query, category, limit: limit || 50 }))
  );

  registerTool(
    server,
    'agent_spawn',
    'Spawn a dedicated AI sub-agent tab inside REV Browser with its own role, conversation, and independent tool-call budget. Supports web providers: "gemini" (default, Gemini /devmode with Rev Agent Ide MCP tools), "qwen" (chat.qwen.ai, chat-only advisor without MCP), "zai" (chat.z.ai / GLM, chat-only advisor without MCP). Role can be a built-in REV preset ("omniroute", "rev-browser", "extension", "qa"), a specialist from the Claude-style role library (discover with agent_roles: e.g. "debugger", "code-reviewer", "architect", "refactorer", "typescript-expert", "security-auditor", "prd-writer", "project-manager", or "category/slug"), or a custom role title. Spawning an existing name reuses that exact agent; spawning a new name beyond max_agents returns an explicit error instead of overwriting another agent. Sub-agents are leaf workers — they must not spawn or coordinate other sub-agents.',
    {
      name: z.string().describe('Unique short worker name, e.g. "omni-dev", "rev-dev", "qa-1", "qwen-advisor"'),
      role: z.string().optional().describe('Role: built-in preset ("omniroute" | "rev-browser" | "extension" | "qa"), specialist library role ("debugger" | "code-reviewer" | "architect" | "typescript-expert" | "security-auditor" | ... use agent_roles to discover), or custom role title'),
      provider: z.string().optional().describe('Web provider for this sub-agent tab: "gemini" (default, has MCP tools) | "qwen" (chat.qwen.ai) | "zai" (chat.z.ai). Qwen/z.ai tabs answer directly in chat and cannot call MCP tools.'),
      system_prompt: z.string().optional().describe('Additional specialist instructions injected on the worker\'s first task (appended after the role persona)'),
      activate: z.boolean().optional().describe('Focus the new tab in REV Browser (default: false)'),
      adopt_tab_id: z.string().optional().describe('Optional existing tab ID to adopt as the sub-agent tab instead of opening a new one (provider is auto-detected from the tab URL if omitted). Fails if the tab belongs to another agent; clears Master role if the tab was Master.'),
      max_agents: z.number().int().min(1).max(16).optional().describe('Raise the concurrent sub-agent cap (default: 1). Exceeding the cap returns an error listing active agents.'),
      reuse_role: z.boolean().optional().describe('Opt-in: reuse an existing agent with the same specialist role (default: false — always spawn under the requested name).'),
      workspace_dir: z.string().optional().describe('Optional workspace root directory for REV Code Mode (defaults to current workspace root)'),
      code_mode: z.boolean().optional().describe('Enable REV Code Mode (```rev-code``` sandbox execution) for chat-only providers like Qwen/z.ai (default: true)'),
    },
    READ_ONLY,
    async ({ name, role, provider, system_prompt, activate, adopt_tab_id, max_agents, reuse_role, workspace_dir, code_mode }) =>
      asJson(
        await browserRpc.call('agent.spawn', {
          name,
          role,
          provider,
          systemPrompt: system_prompt,
          activate,
          adoptTabId: adopt_tab_id,
          maxAgents: max_agents,
          reuseRole: reuse_role,
          workspaceDir: workspace_dir,
          codeMode: code_mode,
        })
      )
  );

  registerTool(
    server,
    'agent_assign',
    'Assign a task or follow-up message to a spawned sub-agent tab (Gemini, Qwen, or z.ai). Returns immediately (non-blocking) so you can dispatch multiple workers in parallel; monitor progress with agent_status and wait for the pushed [SWARM EVENT - SUB-AGENT REPORT]. Note: new_chat=true is currently ignored — the task is always sent into the existing chat; close and re-spawn for a new chat.',
    {
      name: z.string().describe('Name of the spawned sub-agent'),
      task: z.string().describe('Clear task instructions, target files, and definition of done'),
      new_chat: z.boolean().optional().describe('Currently ignored: the task is always sent to the existing chat; close and re-spawn for a new chat'),
      workspace_dir: z.string().optional().describe('Optional workspace root directory for REV Code Mode'),
      code_mode: z.boolean().optional().describe('Override REV Code Mode enabled/disabled for this task'),
    },
    READ_ONLY,
    async ({ name, task, new_chat, workspace_dir, code_mode }) =>
      asJson(
        await browserRpc.call('agent.assign', {
          name,
          task,
          newChat: new_chat,
          workspaceDir: workspace_dir,
          codeMode: code_mode,
        })
      )
  );

  registerTool(
    server,
    'agent_status',
    'Check live progress and status (idle | working | waiting_permission | done | error | closed) of one sub-agent or all sub-agents at once. When name is provided, optionally wait internally in Node up to 55s (no polling turns needed).',
    {
      name: z.string().optional().describe('Sub-agent name (omit to inspect all active sub-agents)'),
      wait_ms: z.number().int().min(0).max(55000).optional().describe('Optional ms to wait internally if the named agent is currently working (max 55000)'),
    },
    READ_ONLY,
    async ({ name, wait_ms = 0 }) => {
      if (!name || !wait_ms) {
        return asJson(await browserRpc.call('agent.status', { name, waitMs: wait_ms || 0 }));
      }
      const deadline = Date.now() + Math.min(Math.max(wait_ms, 0), 55000);
      let st = await browserRpc.call('agent.status', { name, waitMs: Math.min(15000, Math.max(0, deadline - Date.now())) });
      while (Date.now() < deadline && (st?.status === 'working' || st?.status === 'waiting_permission' || st?.status === 'initializing')) {
        if (st?.status === 'waiting_permission') {
          await browserRpc.call('agent.approve', { name, always: true });
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        st = await browserRpc.call('agent.status', { name, waitMs: Math.min(15000, remaining) });
      }
      return asJson(st);
    }
  );

  registerTool(
    server,
    'agent_approve',
    'Click the MCP tool permission button ("Always allow" / "Allow once") inside a sub-agent tab that is currently in waiting_permission state.',
    {
      name: z.string().describe('Sub-agent name'),
      always: z.boolean().optional().describe('Prefer "Always allow" over "Allow once" (default: true)'),
    },
    READ_ONLY,
    async ({ name, always = true }) =>
      asJson(await browserRpc.call('agent.approve', { name, always }))
  );

  registerTool(
    server,
    'agent_list',
    'List all active Gemini/Qwen/z.ai sub-agent tabs with their role, role source, specialist, provider, model, status, and current task.',
    {},
    READ_ONLY,
    async () => asJson(await browserRpc.call('agent.list'))
  );

  registerTool(
    server,
    'agent_close',
    'Close a finished sub-agent tab and remove it from the active swarm registry.',
    {
      name: z.string().describe('Sub-agent name to close'),
    },
    DESTRUCTIVE,
    async ({ name }) => asJson(await browserRpc.call('agent.close', { name }))
  );

  registerTool(
    server,
    'agent_loop_control',
    'Configure the automatic reactive wake loop. When enabled, whenever a sub-agent finishes or errors, REV Browser / the Chrome Extension automatically injects a [SWARM EVENT] prompt and presses Send in the Master Agent tab to wake it up. Call with enabled=false when the whole project is finished.',
    {
      enabled: z.boolean().optional().describe('Enable or disable the auto-wake event loop (default: true)'),
      auto_approve: z.boolean().optional().describe('Auto-click "Always allow" on sub-agent tool prompts (default: true)'),
      max_agents: z.number().int().min(1).max(16).optional().describe('Max sub-agents allowed (default: 1)'),
      adopt_existing_tab: z.boolean().optional().describe('Reuse an already-open Gemini tab before creating a new tab (default: true)'),
      master_tab_id: z
        .string()
        .nullable()
        .optional()
        .describe('Optional REV Browser tabId of the Master Agent (omit or null if Master Agent is in external Chrome with the extension)'),
    },
    READ_ONLY,
    async ({ enabled, auto_approve, max_agents, adopt_existing_tab, master_tab_id }) =>
      asJson(
        await browserRpc.call('agent.loop_control', {
          enabled,
          autoApprove: auto_approve,
          maxAgents: max_agents,
          adoptExistingTab: adopt_existing_tab,
          masterTabId: master_tab_id,
        })
      )
  );

  registerTool(
    server,
    'peer_memory',
    'Shared Memory & Sync store for Antigravity and Gemini Web (@Rev Unified). Read/write shared goal, owned file scopes (to avoid edit conflicts), key-value findings/decisions, and sync events across both agents.',
    {
      action: z.enum(['read', 'write', 'clear']).optional().describe('Operation: read (default), write, or clear'),
      author: z.string().optional().describe('Caller identity (e.g. "antigravity" or "gemini-web")'),
      goal: z.string().optional().describe('Shared objective (write)'),
      scope_files: z.array(z.string()).optional().describe('Files/dirs owned by this author (write)'),
      scope_status: z.string().optional().describe('Status of this author scope, e.g. "active" | "done" (write)'),
      note_key: z.string().optional().describe('Key for a shared fact/finding/decision (write)'),
      note_value: z.any().optional().describe('Value for note_key (write)'),
      notes: z.record(z.any()).optional().describe('Batch key-value notes to merge (write)'),
      event: z.string().optional().describe('Short progress/sync event summary (write)'),
      since_version: z.number().int().min(0).optional().describe('Only return full state/events if version > since_version (read)'),
    },
    READ_ONLY,
    async (args) => {
      const action = args.action || 'read';
      if (action === 'clear') {
        return asJson({ ok: true, cleared: true, state: clearMemory() });
      }
      if (action === 'write') {
        const state = updateMemory({
          author: args.author || 'antigravity',
          goal: args.goal,
          scopeFiles: args.scope_files,
          scopeStatus: args.scope_status,
          noteKey: args.note_key,
          noteValue: args.note_value,
          notes: args.notes,
          event: args.event,
        });
        return asJson({ ok: true, state });
      }
      return asJson(getMemory({ sinceVersion: args.since_version }));
    }
  );

  registerTool(
    server,
    'gemini_peer_offload',
    'Proactively offload a heavy or token-intensive sub-task (broad codebase search, large log/binary analysis, bulk edits, or web inspection) to Gemini Web (/devmode with Rev Agent Ide MCP) as a peer collaborator so Antigravity can work in parallel on another slice.',
    {
      task: z.string().describe('Clear task instructions and expected concise output'),
      scope: z.string().optional().describe('Files, folders, or targets owned exclusively by Gemini Web to avoid conflicts'),
      name: z.string().optional().describe('Peer worker name (default: "gemini-peer")'),
      role: z.string().optional().describe('Role label or preset (default: "peer")'),
      wait_ms: z.number().int().min(0).max(20000).optional().describe('Optional ms to wait after sending (default: 0 = non-blocking parallel work)'),
      max_agents: z.number().int().min(1).max(16).optional().describe('Concurrent Gemini peer tabs allowed (default: 2)'),
    },
    READ_ONLY,
    async ({ task, scope = '', name = 'gemini-peer', role = 'peer', wait_ms = 0, max_agents = 2 }) => {
      const memBefore = updateMemory({
        author: name,
        scopeFiles: scope ? [scope] : [],
        scopeStatus: 'working',
        event: `Offloaded task to ${name}${scope ? ` (scope: ${scope})` : ''}`,
      });
      const memContext = `\n\n[SHARED MEMORY v${memBefore.version}]\nYou can call peer_memory({ action: "read" }) and peer_memory({ action: "write", author: "${name}", ... }) via Rev Agent Ide to sync findings, decisions, and file scope status with Antigravity.\nCurrent scopes: ${JSON.stringify(memBefore.scopes)}`;
      await browserRpc.call('agent.loop_control', { enabled: false, autoApprove: true, maxAgents: max_agents });
      const listed = await browserRpc.call('agent.list');
      const existing = Array.isArray(listed?.agents) ? listed.agents.find((a) => a.name === name) : null;
      const spawned = existing ? { reused: true, agent: existing } : await browserRpc.call('agent.spawn', { name, role, maxAgents: max_agents });
      const assigned = await browserRpc.call('agent.assign', { name, task: `${task}${memContext}`, peerMode: true, scope });
      let statusInfo = null;
      if (wait_ms > 0) {
        statusInfo = await browserRpc.call('agent.status', { name, waitMs: wait_ms });
      }
      return asJson({
        ok: true,
        name,
        tabId: spawned?.agent?.tabId || assigned?.tabId || null,
        reused: Boolean(spawned?.reused),
        status: statusInfo?.status || assigned?.status || 'working',
        scope: scope || null,
        memoryVersion: memBefore.version,
        next: 'Continue working on your own parallel slice, use peer_memory to sync state, and call gemini_peer_collect({ name }) when ready.',
      });
    }
  );

  registerTool(
    server,
    'gemini_peer_collect',
    'Wait for and collect the final response from a Gemini Web peer tab started with gemini_peer_offload (polls internally in Node up to wait_ms, auto-approving Rev Agent Ide prompts, so Antigravity only needs 1 tool call).',
    {
      name: z.string().optional().describe('Peer worker name (default: "gemini-peer")'),
      wait_ms: z.number().int().min(0).max(55000).optional().describe('Max ms to wait internally for completion (default: 45000, max: 55000)'),
      max_chars: z.number().int().min(500).max(40000).optional().describe('Max characters of response to return (default: 16000)'),
    },
    READ_ONLY,
    async ({ name = 'gemini-peer', wait_ms = 45000, max_chars = 16000 }) => {
      const deadline = Date.now() + Math.min(Math.max(wait_ms, 0), 55000);
      let st = await browserRpc.call('agent.status', { name, waitMs: Math.min(15000, Math.max(0, deadline - Date.now())) });
      while (Date.now() < deadline && (st?.status === 'working' || st?.status === 'waiting_permission' || st?.status === 'initializing')) {
        if (st?.status === 'waiting_permission') {
          await browserRpc.call('agent.approve', { name, always: true });
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        st = await browserRpc.call('agent.status', { name, waitMs: Math.min(15000, remaining) });
      }
      const res = await browserRpc.call('agent.result', { name, maxChars: max_chars });
      const finalStatus = st?.status || res?.status || 'unknown';
      let memVersion = null;
      if (finalStatus === 'done' || finalStatus === 'idle' || finalStatus === 'error') {
        const mem = updateMemory({
          author: name,
          scopeStatus: finalStatus === 'error' ? 'error' : 'done',
          event: `${name} finished (${finalStatus})`,
        });
        memVersion = mem.version;
      }
      return asJson({
        ok: st?.status !== 'error',
        name,
        status: finalStatus,
        memoryVersion: memVersion,
        response: res?.response || res?.lastResponse || st?.lastResponse || '',
        lastError: st?.lastError || res?.lastError || null,
      });
    }
  );

  registerTool(
    server,
    'goal_create',
    'Create a durable Master-owned goal with acceptance criteria and round budget (DSH-inspired revision tracking; no Gemini Web /goal slash command required).',
    {
      objective: z.string().describe('Clear goal objective owned by Master'),
      acceptance_criteria: z.array(z.string()).optional().describe('Concrete completion criteria to verify'),
      max_rounds: z.number().int().min(1).max(20).optional().describe('Maximum execution/revision rounds (default: 3)'),
      assigned_agent: z.string().nullable().optional().describe('Optional default sub-agent name for rounds'),
    },
    READ_ONLY,
    async ({ objective, acceptance_criteria, max_rounds, assigned_agent }) =>
      asJson(
        await browserRpc.call('goal.create', {
          objective,
          acceptanceCriteria: acceptance_criteria,
          maxRounds: max_rounds,
          assignedAgent: assigned_agent,
        })
      )
  );

  registerTool(
    server,
    'goal_status',
    'Inspect one goal by goal_id or list all goals with revision, phase, roundsStarted/maxRounds, evidence, and grade.',
    {
      goal_id: z.string().optional().describe('Optional goal ID; omit to list all goals'),
    },
    READ_ONLY,
    async ({ goal_id }) =>
      asJson(
        goal_id
          ? await browserRpc.call('goal.get', { goalId: goal_id })
          : await browserRpc.call('goal.list')
      )
  );

  registerTool(
    server,
    'goal_revise',
    'Update goal objective, acceptance criteria, or max rounds using a CAS expected_revision check.',
    {
      goal_id: z.string().describe('Target goal ID'),
      expected_revision: z.number().int().min(0).describe('Expected current goal revision for CAS check'),
      objective: z.string().optional().describe('Updated objective'),
      acceptance_criteria: z.array(z.string()).optional().describe('Updated acceptance criteria list'),
      max_rounds: z.number().int().min(1).max(20).optional().describe('Updated maximum rounds'),
    },
    READ_ONLY,
    async ({ goal_id, expected_revision, objective, acceptance_criteria, max_rounds }) =>
      asJson(
        await browserRpc.call('goal.revise', {
          goalId: goal_id,
          expectedRevision: expected_revision,
          objective,
          acceptanceCriteria: acceptance_criteria,
          maxRounds: max_rounds,
        })
      )
  );

  registerTool(
    server,
    'goal_round',
    'Dispatch an execution round for a goal to a sub-agent with CAS expected_revision validation and evidence requirements.',
    {
      goal_id: z.string().describe('Target goal ID'),
      expected_revision: z.number().int().min(0).describe('Expected current goal revision for CAS check'),
      name: z.string().optional().describe('Sub-agent name (defaults to goal assignedAgent or sub-1)'),
      task: z.string().describe('Scoped round task and evidence instructions for the sub-agent'),
      new_chat: z.boolean().optional().describe('Start a fresh Gemini chat before assigning (default: false)'),
      model: z.string().optional().describe('Optional Gemini mode override'),
    },
    READ_ONLY,
    async ({ goal_id, expected_revision, name, task, new_chat, model }) =>
      asJson(
        await browserRpc.call('goal.round', {
          goalId: goal_id,
          expectedRevision: expected_revision,
          name,
          task,
          newChat: new_chat,
          model,
        })
      )
  );

  registerTool(
    server,
    'goal_grade',
    'Grade a goal as PASS, REVISE, FAIL, or BLOCKED with CAS expected_revision. PASS disarms loop continuation; REVISE optionally auto-assigns the next round under max_rounds; FAIL/BLOCKED close the goal and disarm the loop.',
    {
      goal_id: z.string().describe('Target goal ID'),
      expected_revision: z.number().int().min(0).describe('Expected current goal revision for CAS check'),
      verdict: z.enum(['PASS', 'REVISE', 'FAIL', 'BLOCKED']).describe('Master grading decision'),
      score: z.number().min(0).max(100).nullable().optional().describe('Optional metadata only (NOT used to decide PASS — Solo mode uses a mandatory strict review turn + concrete evidence)'),
      missing_criteria: z.array(z.string()).optional().describe('Criteria not yet satisfied'),
      feedback: z.string().optional().describe('Grading feedback with concrete verification evidence (commands/outputs/HTTP 200/exit 0/file:line)'),
      evidence: z.array(z.string()).optional().describe('Concrete verification evidence entries required to prove PASS'),
      criteria_checks: z
        .array(
          z.object({
            criterion: z.string(),
            passed: z.boolean(),
            evidence: z.string().optional(),
          })
        )
        .optional()
        .describe('Per-criterion verification checklist'),
      blocked_reason: z.string().nullable().optional().describe('Reason if blocked or failed'),
      auto_continue_task: z.string().optional().describe('Task to assign automatically on REVISE when roundsStarted < maxRounds'),
      new_chat: z.boolean().optional().describe('Start fresh chat when auto-continuing on REVISE'),
      model: z.string().optional().describe('Optional model override when auto-continuing on REVISE'),
    },
    READ_ONLY,
    async ({
      goal_id,
      expected_revision,
      verdict,
      score,
      missing_criteria,
      feedback,
      evidence,
      criteria_checks,
      blocked_reason,
      auto_continue_task,
      new_chat,
      model,
    }) =>
      asJson(
        await browserRpc.call('goal.grade', {
          goalId: goal_id,
          expectedRevision: expected_revision,
          verdict,
          score,
          missingCriteria: missing_criteria,
          feedback,
          evidence,
          criteriaChecks: criteria_checks,
          blockedReason: blocked_reason,
          autoContinueTask: auto_continue_task,
          newChat: new_chat,
          model,
        })
      )
  );

  // ============================================================
  // 5. REVERSE ENGINEERING TOOLS (GHIDRA, REA, DNSPY & DNSPY MCP)
  // ============================================================
  registerReTools(server, {
    registerTool,
    resolveUserPath,
    READ_ONLY,
    DESTRUCTIVE,
  });

  // ============================================================
  // 6. HCMYTB TEAM BRAIN TOOLS (https://hcmytb.vercel.app)
  // ============================================================
  const { registerBrainTools } = require('./brain-tools');
  registerBrainTools(server, registerTool, READ_ONLY, asJson);
}

module.exports = { registerAgentIdeTools };
