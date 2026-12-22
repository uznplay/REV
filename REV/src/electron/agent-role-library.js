// Claude-Code-style specialist role library for REV Swarm sub-agents.
// Loads the markdown specialist definitions (YAML-ish frontmatter: name/description/tools + body prompt)
// from the local `claude-code-subagents-main` collection and exposes them to the swarm manager:
//   - listRoles({ category, query, limit })  -> compact catalogue for the Master to route tasks
//   - resolveRole(input)                     -> lookup by "category/slug", "slug", or name
//   - buildRoleSystemPrompt(input, opts)     -> specialist persona prompt adapted to the provider's tools
//
// The library directory is resolved like every other REV workspace path:
//   1. REV_SUBAGENTS_DIR env var
//   2. <workspaceRoot>/claude-code-subagents-main
//   3. <appDir>/claude-code-subagents-main
//   4. sibling of appDir, and a few relative fallbacks

'use strict';

const fs = require('fs');
const path = require('path');
const { workspace } = require('../platform/workspace');

const LIBRARY_DIR_NAMES = ['claude-code-subagents-main', 'claude-code-subagents', 'subagents'];
const NON_ROLE_FILES = new Set([
  'claude.md',
  'readme.md',
  'contributing.md',
  'license.md',
  'workflows.md',
  'workflow_config.md',
  'changelog.md',
]);
const MAX_BODY_CHARS = 14000;
const MAX_DESCRIPTION_CHARS = 320;
const CACHE_TTL_MS = 30000;

function isDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function candidateRoots() {
  const roots = [];
  if (process.env.REV_SUBAGENTS_DIR) roots.push(process.env.REV_SUBAGENTS_DIR);
  const baseDirs = [workspace?.paths?.root, workspace?.appDir].filter(Boolean);
  for (const base of baseDirs) {
    for (const dirName of LIBRARY_DIR_NAMES) {
      roots.push(path.join(base, dirName));
      roots.push(path.resolve(base, '..', dirName));
    }
  }
  roots.push(path.resolve(__dirname, '..', '..', '..', 'claude-code-subagents-main'));
  return [...new Set(roots.map((p) => path.resolve(p)))];
}

function findLibraryRoot() {
  for (const root of candidateRoots()) {
    if (isDir(root) && isDir(path.join(root, 'core'))) return root;
  }
  return null;
}

function parseFrontmatter(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: text.trim() };
  const meta = {};
  let currentKey = null;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[1].trim().toLowerCase();
      meta[currentKey] = keyMatch[2].trim().replace(/^["']|["']$/g, '');
    } else if (currentKey && /^\s+/.test(line)) {
      // indented continuation line of a multi-line scalar
      meta[currentKey] = `${meta[currentKey]} ${line.trim()}`.trim();
    }
  }
  for (const key of ['name', 'description', 'tools']) {
    if (meta[key] !== undefined) meta[key] = String(meta[key]).trim();
  }
  return { meta, body: match[2].trim() };
}

function firstParagraph(body) {
  const lines = String(body || '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (out.length) break;
      continue;
    }
    if (/^#{1,6}\s/.test(trimmed)) {
      if (out.length) break;
      continue;
    }
    out.push(trimmed);
  }
  return out.join(' ').trim();
}

function trimPromptBody(body) {
  const text = String(body || '').trim();
  if (text.length <= MAX_BODY_CHARS) return text;
  const cut = text.slice(0, MAX_BODY_CHARS);
  const lastBreak = Math.max(cut.lastIndexOf('\n## '), cut.lastIndexOf('\n### '), cut.lastIndexOf('\n\n'));
  const safe = lastBreak > MAX_BODY_CHARS * 0.55 ? cut.slice(0, lastBreak) : cut;
  return `${safe.trimEnd()}\n...[specialist guidance condensed: ${safe.length}/${text.length} chars]`;
}

function walkMarkdownFiles(dir, category, acc) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(full, category ? `${category}/${entry.name}` : entry.name, acc);
      continue;
    }
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    if (!category && NON_ROLE_FILES.has(entry.name.toLowerCase())) continue;
    acc.push({ full, category });
  }
}

let cache = { root: null, at: 0, roles: [], byKey: new Map() };

function buildIndex({ force = false } = {}) {
  const root = findLibraryRoot();
  if (!root) {
    cache = { root: null, at: Date.now(), roles: [], byKey: new Map() };
    return cache;
  }
  if (!force && cache.root === root && Date.now() - cache.at < CACHE_TTL_MS) return cache;

  const files = [];
  walkMarkdownFiles(root, '', files);
  const roles = [];
  const byKey = new Map();
  for (const { full, category } of files) {
    let raw = '';
    try {
      raw = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const { meta, body } = parseFrontmatter(raw);
    const slug = path.basename(full, '.md');
    const name = String(meta.name || slug).trim() || slug;
    const description = String(meta.description || firstParagraph(body)).replace(/\s+/g, ' ').trim();
    const tools = String(meta.tools || '')
      .split(/[\s,]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const role = {
      slug,
      name,
      category: category || 'general',
      role: category ? `${category}/${slug}` : slug,
      description,
      tools,
      file: full,
    };
    roles.push(role);
    for (const key of [role.role, slug, name]) {
      const norm = String(key || '').toLowerCase();
      if (norm && !byKey.has(norm)) byKey.set(norm, role);
    }
  }
  roles.sort((a, b) => a.role.localeCompare(b.role));
  cache = { root, at: Date.now(), roles, byKey };
  return cache;
}

function getLibraryInfo() {
  const idx = buildIndex();
  return { root: idx.root, count: idx.roles.length };
}

function normalizeRoleKey(input) {
  return String(input || '')
    .trim()
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.md$/, '')
    .replace(/\s+/g, '-');
}

function resolveRole(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const idx = buildIndex();
  const key = normalizeRoleKey(raw);
  if (idx.byKey.has(key)) return idx.byKey.get(key);
  const slug = key.split('/').pop();
  if (idx.byKey.has(slug)) return idx.byKey.get(slug);
  // Unique suffix match, e.g. "fintech/hipaa-expert" or "healthcare/hipaa-expert" vs "hipaa-expert"
  const matches = idx.roles.filter((r) => r.role.toLowerCase().endsWith(`/${key}`) || r.role.toLowerCase().endsWith(`-${key}`));
  if (matches.length === 1) return matches[0];
  return null;
}

function summarizeRole(role) {
  return {
    role: role.role,
    name: role.name,
    category: role.category,
    description:
      role.description.length > MAX_DESCRIPTION_CHARS
        ? `${role.description.slice(0, MAX_DESCRIPTION_CHARS - 3)}...`
        : role.description,
  };
}

function listRoles({ category = '', query = '', limit = 0 } = {}) {
  const idx = buildIndex();
  const cat = String(category || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  const q = String(query || '').trim().toLowerCase();
  let roles = idx.roles;
  if (cat) roles = roles.filter((r) => r.category.toLowerCase() === cat || r.category.toLowerCase().startsWith(`${cat}/`));
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    roles = roles.filter((r) => {
      const haystack = `${r.role} ${r.name} ${r.description}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }
  const total = roles.length;
  const max = Number(limit) > 0 ? Math.floor(Number(limit)) : total;
  const categoryCounts = new Map();
  for (const r of idx.roles) {
    const top = r.category.split('/')[0];
    categoryCounts.set(top, (categoryCounts.get(top) || 0) + 1);
  }
  return {
    library: idx.root,
    total: idx.roles.length,
    matched: total,
    categories: [...categoryCounts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ category: name, count })),
    roles: roles.slice(0, max).map(summarizeRole),
    truncated: total > max,
  };
}

function buildRoleSystemPrompt(input, { hasMcpTools = true, providerLabel = '' } = {}) {
  const role = resolveRole(input);
  if (!role) return null;
  let raw = '';
  try {
    raw = fs.readFileSync(role.file, 'utf8');
  } catch {
    return null;
  }
  const { body } = parseFrontmatter(raw);
  const prompt = trimPromptBody(body || role.description);
  const toolNote = hasMcpTools
    ? 'Tool note: in this environment your execution tools are the Rev Agent Ide MCP tools (not the Claude Code tool names mentioned in the guidance above). Use the available MCP tools to inspect, edit, and verify.'
    : `Note: this provider chat (${providerLabel || 'web chat'}) has no MCP/file/terminal tools. Ignore references to local tools (Bash/Read/Grep/Write/etc.) in the guidance above; apply the specialist methodology and answer directly in this chat.`;
  return `${prompt}\n\n${toolNote}`;
}

module.exports = {
  findLibraryRoot,
  parseFrontmatter,
  getLibraryInfo,
  resolveRole,
  listRoles,
  buildRoleSystemPrompt,
  normalizeRoleKey,
};
