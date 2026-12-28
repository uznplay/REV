'use strict';

/**
 * Safe local workspace tool executor + ReAct JSON protocol parser
 * for Muse Studio Sub-Agent MCP Bridge (`POST /api/muse/subagent/agent`).
 *
 * Security:
 *  - Every filesystem path is strictly resolved & jailed inside `cwd`.
 *  - `write_file` / `edit_file` require `allowWrite === true`.
 *  - `run_ps` requires `allowShell === true` and blocks catastrophic system commands.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__']);
const DANGEROUS_PS_RE = /\b(?:format-volume|format\s+[a-z]:|clear-disk|remove-item\s+.*-recurse\s+.*(?:[a-z]:\\|\/)\s*$|rm\s+-rf\s+\/|shutdown\b|restart-computer\b|stop-computer\b|reg\s+delete\s+hklm)\b/i;

function resolveSafePath(cwd, relOrAbs) {
  const root = path.resolve(cwd || process.cwd());
  const raw = String(relOrAbs || '.').trim() || '.';
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  const rootCmp = process.platform === 'win32' ? root.toLowerCase() : root;
  const targetCmp = process.platform === 'win32' ? target.toLowerCase() : target;
  if (targetCmp !== rootCmp && !targetCmp.startsWith(rootCmp + path.sep)) {
    throw new Error(`Path outside workspace cwd: ${raw}`);
  }
  return target;
}

function truncate(text, maxChars = 8000) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars) + `\n... [truncated ${s.length - maxChars} chars]`;
}

function listDir(cwd, relPath = '.') {
  const dir = resolveSafePath(cwd, relPath);
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => !IGNORE_DIRS.has(e.name))
    .slice(0, 120)
    .map((e) => (e.isDirectory() ? `[DIR]  ${e.name}` : `[FILE] ${e.name}`));
  return entries.length ? entries.join('\n') : '(empty directory)';
}

function readFileSafe(cwd, relPath, startLine = 1, endLine = 250) {
  const file = resolveSafePath(cwd, relPath);
  const stat = fs.statSync(file);
  if (stat.isDirectory()) throw new Error('Target is a directory, use list_dir.');
  if (stat.size > 2 * 1024 * 1024) throw new Error('File too large (>2MB). Use grep_search instead.');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const s = Math.max(1, Number(startLine) || 1);
  const e = Math.min(lines.length, Math.max(s, Number(endLine) || (s + 249)));
  const slice = lines.slice(s - 1, e).map((ln, idx) => `${s + idx}: ${ln}`).join('\n');
  return truncate(`File: ${relPath} (lines ${s}-${e} of ${lines.length})\n${slice}`, 10000);
}

function grepSearch(cwd, pattern, relPath = '.') {
  const root = resolveSafePath(cwd, relPath);
  const pat = String(pattern || '');
  if (!pat) throw new Error('Missing search pattern.');
  let re = null;
  try { re = new RegExp(pat, 'i'); } catch { re = null; }
  const hits = [];

  const walk = (dir) => {
    if (hits.length >= 40) return;
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (hits.length >= 40) return;
      if (IGNORE_DIRS.has(it.name)) continue;
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        walk(full);
      } else {
        try {
          const st = fs.statSync(full);
          if (st.size > 512 * 1024) continue;
          const content = fs.readFileSync(full, 'utf8');
          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length && hits.length < 40; i += 1) {
            const matched = re ? re.test(lines[i]) : lines[i].toLowerCase().includes(pat.toLowerCase());
            if (matched) {
              const rel = path.relative(path.resolve(cwd), full).replace(/\\/g, '/');
              hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
            }
          }
        } catch {
          // Skip binary/unreadable files
        }
      }
    }
  };
  const st = fs.statSync(root);
  if (st.isFile()) {
    const content = fs.readFileSync(root, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < 40; i += 1) {
      if (re ? re.test(lines[i]) : lines[i].toLowerCase().includes(pat.toLowerCase())) {
        hits.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
      }
    }
  } else {
    walk(root);
  }
  return hits.length ? hits.join('\n') : '(no matches)';
}

function writeFileSafe(cwd, relPath, content) {
  const file = resolveSafePath(cwd, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(content ?? ''), 'utf8');
  return `OK: wrote ${String(content ?? '').length} chars to ${relPath}`;
}

function editFileSafe(cwd, relPath, target, replacement) {
  const file = resolveSafePath(cwd, relPath);
  const src = fs.readFileSync(file, 'utf8');
  const tgt = String(target ?? '');
  if (!tgt) throw new Error('Missing target text.');
  const idx = src.indexOf(tgt);
  if (idx === -1) throw new Error(`Target text not found in ${relPath}`);
  if (src.indexOf(tgt, idx + 1) !== -1) {
    throw new Error(`Target text appears multiple times in ${relPath}; include more surrounding context.`);
  }
  const updated = src.slice(0, idx) + String(replacement ?? '') + src.slice(idx + tgt.length);
  fs.writeFileSync(file, updated, 'utf8');
  return `OK: edited ${relPath}`;
}

function runPowerShell(cwd, command, timeoutSec = 30) {
  return new Promise((resolve) => {
    const cmd = String(command || '').trim();
    if (!cmd) return resolve('ERROR: Empty PowerShell command.');
    if (DANGEROUS_PS_RE.test(cmd)) return resolve('ERROR: Blocked potentially destructive command.');
    const ms = Math.max(3000, Math.min(60000, (Number(timeoutSec) || 30) * 1000));
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { cwd: path.resolve(cwd || process.cwd()), timeout: ms, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const out = [
          stdout ? `STDOUT:\n${stdout.trim()}` : '',
          stderr ? `STDERR:\n${stderr.trim()}` : '',
          err ? `EXIT_CODE: ${err.code || 1}` : 'EXIT_CODE: 0',
        ].filter(Boolean).join('\n\n');
        resolve(truncate(out, 6000));
      }
    );
  });
}

async function executeLocalTool({ tool, args = {}, cwd, allowWrite = false, allowShell = false }) {
  try {
    const t = String(tool || '').trim().toLowerCase();
    if (t === 'list_dir') return listDir(cwd, args.path || '.');
    if (t === 'read_file') return readFileSafe(cwd, args.path, args.startLine, args.endLine);
    if (t === 'grep_search') return grepSearch(cwd, args.pattern, args.path || '.');
    if (t === 'write_file') {
      if (!allowWrite) return 'ERROR: write_file disabled (allowWrite=false).';
      return writeFileSafe(cwd, args.path, args.content);
    }
    if (t === 'edit_file') {
      if (!allowWrite) return 'ERROR: edit_file disabled (allowWrite=false).';
      return editFileSafe(cwd, args.path, args.target, args.replacement);
    }
    if (t === 'run_ps') {
      if (!allowShell) return 'ERROR: run_ps disabled (allowShell=false).';
      return await runPowerShell(cwd, args.command, args.timeoutSec);
    }
    return `ERROR: Unknown tool "${tool}". Allowed: list_dir, read_file, grep_search${allowWrite ? ', write_file, edit_file' : ''}${allowShell ? ', run_ps' : ''}.`;
  } catch (err) {
    return `ERROR: ${err?.message || String(err)}`;
  }
}

function parseAgentAction(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) return null;
  const candidates = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(txt))) candidates.push(m[1].trim());
  candidates.push(txt);
  const firstBrace = txt.indexOf('{');
  const lastBrace = txt.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(txt.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (!obj || typeof obj !== 'object') continue;
      if (obj.done === true) return { type: 'done', answer: String(obj.answer ?? obj.summary ?? '') };
      if (typeof obj.tool === 'string' && obj.tool.trim()) {
        return { type: 'tool', tool: obj.tool.trim(), args: obj.args && typeof obj.args === 'object' ? obj.args : {} };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function buildAgentSystemPrompt({ cwd, task, allowWrite = false, allowShell = false, maxSteps = 8 }) {
  const tools = [
    '- list_dir: {"path":"."}',
    '- read_file: {"path":"relative/file.js","startLine":1,"endLine":200}',
    '- grep_search: {"pattern":"text_or_regex","path":"."}',
  ];
  if (allowWrite) {
    tools.push('- write_file: {"path":"relative/file.js","content":"..."}');
    tools.push('- edit_file: {"path":"relative/file.js","target":"exact old text","replacement":"new text"}');
  }
  if (allowShell) {
    tools.push('- run_ps: {"command":"Get-ChildItem","timeoutSec":30}');
  }
  return [
    'You are an autonomous sub-agent worker running inside REV 2 Orchestrator with local workspace tool access.',
    `Workspace cwd: ${cwd}`,
    `Max steps: ${maxSteps}`,
    'Available tools:',
    ...tools,
    '',
    'STRICT PROTOCOL: Reply with ONLY ONE JSON object per turn (no extra prose):',
    '1) To call a tool: {"tool":"<name>","args":{...}}',
    '2) When finished: {"done":true,"answer":"<concise final report>"}',
    '',
    `TASK: ${task}`,
  ].join('\n');
}

module.exports = {
  resolveSafePath,
  executeLocalTool,
  parseAgentAction,
  buildAgentSystemPrompt,
};
